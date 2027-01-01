import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { certify, certifyOptions, dataVerdict, type CertifyDeps, type DataState } from '../../scripts/channel/certify';
import { readDraft } from '../../scripts/channel/channelPublishing';

const state = (): DataState => ({
  migrations: [
    { id: 1, timestamp: 1588286400000, name: 'InitialMigration1588286400000' },
    { id: 2, timestamp: 1791809300081, name: 'MigrateAgentMcpToolPermissions1791809300081' },
  ],
  schema: [{ type: 'table', name: 'workflow_entity', tbl_name: 'workflow_entity', sql: 'CREATE TABLE workflow_entity (id text)' }],
});
const exported = [{ id: 'boundaryCertify1', name: 'Certification', nodes: [{ name: 'Start' }], updatedAt: '2026-12-28T18:00:00.000Z' }];
const verdict = (over: Partial<Parameters<typeof dataVerdict>[0]> = {}) =>
  dataVerdict({ before: state(), after: state(), workflowsBefore: exported, workflowsAfter: structuredClone(exported), ...over });

describe('dataVerdict', () => {
  it('is false only when the migrations, the schema and the workflow are the same', () => {
    expect(verdict()).toEqual({ migrates: false, reasons: [] });
  });

  it('is true for a migration added, removed or renamed', () => {
    const added = state();
    added.migrations.push({ id: 3, timestamp: 1792000000000, name: 'AddThing1792000000000' });
    expect(verdict({ after: added })).toEqual({ migrates: true, reasons: [expect.stringContaining('AddThing1792000000000')] });
    const removed = state();
    removed.migrations.pop();
    expect(verdict({ after: removed }).migrates).toBe(true);
  });

  it('is true for a changed schema with the same migrations', () => {
    const changed = state();
    changed.schema[0].sql = 'CREATE TABLE workflow_entity (id text, extra text)';
    expect(verdict({ after: changed })).toEqual({ migrates: true, reasons: [expect.stringContaining('workflow_entity')] });
  });

  it('is true when the old version doesn’t export the same workflow', () => {
    expect(verdict({ workflowsAfter: [{ ...exported[0], nodes: [] }] }).migrates).toBe(true);
    expect(verdict({ workflowsAfter: [] }).migrates).toBe(true);
  });

  it('is true when there was nothing to compare', () => {
    const empty: DataState = { migrations: [], schema: [] };
    expect(verdict({ before: empty, after: empty }).migrates).toBe(true);
    expect(verdict({ workflowsBefore: [], workflowsAfter: [] }).migrates).toBe(true);
  });
});

describe('certify', () => {
  const DIGEST = `sha256:${'a'.repeat(64)}`;
  const NEW = `n8nio/n8n:2.50.16@${DIGEST}`;

  /** What the new version changes in the data, or what the old one then exports. */
  interface Data {
    migrationAfter?: boolean;
    secondExport?: 'changed' | 'missing';
  }

  /** A Docker whose volume keeps each exported file, and whose copies hold what n8n would have left by then. */
  function deps(over: Partial<CertifyDeps> & { fail?: (command: string) => boolean; existing?: string; volumes?: string; data?: Data } = {}) {
    const calls: string[][] = [];
    const images: string[] = [];
    const lines: string[] = [];
    let workDir = '';
    const volume = new Map<string, unknown>();
    const docker = vi.fn(async (args: string[]) => {
      const command = args.join(' ');
      calls.push(args);
      if (over.fail?.(command)) throw new Error(`failed: ${command.slice(0, 20)}`);
      if (args[0] === 'ps') return over.existing ?? '';
      if (args[0] === 'cp') {
        mkdirSync(args[2], { recursive: true });
        for (const [name, workflows] of volume) writeFileSync(path.join(args[2], name), JSON.stringify(workflows));
      }
      if (args[0] === 'volume') return over.volumes ?? '';
      if (args.includes('export:workflow')) {
        const second = images.length === 3;
        const name = path.basename(args.find((arg) => arg.startsWith('--output='))!);
        const workflows = second && over.data?.secondExport === 'changed' ? [{ ...exported[0], nodes: [] }] : exported;
        if (!(second && over.data?.secondExport === 'missing')) volume.set(name, workflows);
      }
      if (args.includes('up')) {
        const file = args[args.indexOf('-f') + 1];
        workDir = path.dirname(file);
        const compose = JSON.parse(readFileSync(file, 'utf8')) as { services: { n8n: Record<string, unknown> } };
        images.push(String(compose.services.n8n.image));
        expect(compose.services.n8n).not.toHaveProperty('ports');
        expect(compose.services.n8n).not.toHaveProperty('container_name');
      }
      return '';
    });
    const made: CertifyDeps = {
      docker,
      query: vi.fn(async (file: string, sql: string) => {
        if (sql.includes('sqlite_master')) return state().schema;
        const added = over.data?.migrationAfter && path.basename(path.dirname(file)) === 'after';
        return added ? [...state().migrations, { id: 3, timestamp: 1792000000000, name: 'AddThing1792000000000' }] : state().migrations;
      }),
      stackImage: vi.fn(async (id: string) =>
        id === 'twenty'
          ? { ref: 'twentycrm/twenty:v2.71.0', repository: 'twentycrm/twenty', tag: 'v2.71.0', digest: null }
          : { ref: 'n8nio/n8n:2.50.8', repository: 'n8nio/n8n', tag: '2.50.8', digest: null }
      ),
      resolveIndex: vi.fn(async () => ({ digest: DIGEST, platforms: ['linux/amd64', 'linux/arm64'] })),
      print: (line) => void lines.push(line),
      interrupted: () => false,
      ...over,
    };
    return { deps: made, calls, images, lines, workDir: () => workDir };
  }
  const options = (id = 'n8n', version = '2.50.16') => certifyOptions([id, version, '--stack', 'v0.3.25']);

  it('starts old, new, then old on one volume, and prints an entry that needs only its summary', async () => {
    const run = deps();
    const entry = await certify(options(), run.deps);
    expect(run.images).toEqual(['n8nio/n8n:2.50.8', NEW, 'n8nio/n8n:2.50.8']);
    expect(entry).toEqual({ id: 'n8n', version: '2.50.16', images: { N8N_IMAGE: NEW }, stack: ['v0.3.25'], migrates: false, summary: [] });
    const printed = run.lines.join('\n');
    expect(JSON.parse(printed.slice(printed.indexOf('{')))).toEqual(entry);
    expect(() => readDraft({ channel: 'beta', addons: [entry] }, 'beta')).toThrow('shape');
    expect(readDraft({ channel: 'beta', addons: [{ ...entry, summary: ['Fixes.'] }] }, 'beta').addons[0].migrates).toBe(false);
  });

  it('touches only its own project, and removes it with its volumes and folder', async () => {
    const run = deps();
    await certify(options(), run.deps);
    const compose = run.calls.filter(([first]) => first === 'compose');
    const project = compose[0][2];
    expect(project).toMatch(/^boundary-certify-[0-9a-f]{8}$/);
    for (const args of compose) expect(args.slice(0, 4)).toEqual(['compose', '-p', project, '-f']);
    for (const args of run.calls.filter(([first]) => first === 'cp')) expect(args[1].startsWith(`${project}-`)).toBe(true);
    expect(new Set(run.calls.map(([first]) => first))).toEqual(new Set(['ps', 'volume', 'pull', 'compose', 'cp']));
    expect(run.calls.at(-1)).toEqual(expect.arrayContaining(['down', '--volumes']));
    expect(existsSync(run.workDir())).toBe(false);
  });

  it('refuses to start beside a container of another check', async () => {
    const run = deps({ existing: 'boundary-certify-01234567-n8n-1\n' });
    await expect(certify(options(), run.deps)).rejects.toThrow('boundary-certify-01234567-n8n-1');
    const volume = deps({ volumes: 'boundary-certify-01234567_n8n_storage\nother\n' });
    await expect(certify(options(), volume.deps)).rejects.toThrow('boundary-certify-01234567_n8n_storage');
    for (const { calls } of [run, volume]) expect(calls.filter(([first]) => first !== 'ps' && first !== 'volume')).toEqual([]);
  });

  it.each<[string, Data, string]>([
    ['the new version adds a migration', { migrationAfter: true }, 'AddThing1792000000000'],
    ['the old version then exports something else', { secondExport: 'changed' }, 'same workflow'],
    ['the old version then writes no export', { secondExport: 'missing' }, 'didn’t finish'],
  ])('gives true when %s', async (_name, data, reason) => {
    const run = deps({ data });
    expect(await certify(options(), run.deps)).toMatchObject({ migrates: true });
    expect(run.lines.join('\n')).toContain(reason);
  });

  it.each(['pull', ' up ', 'import:workflow', 'cp '])('gives true and still cleans up when “%s” fails', async (step) => {
    const run = deps({ fail: (command) => command.includes(step) });
    expect(await certify(options(), run.deps)).toMatchObject({ migrates: true });
    expect(run.lines.join('\n')).toContain('failed:');
    expect(run.calls.at(-1)).toContain('down');
  });

  it('says what is left when the cleanup fails', async () => {
    const run = deps({ fail: (command) => command.includes(' down ') });
    await expect(certify(options(), run.deps)).rejects.toThrow(/docker compose -p boundary-certify-\w+ down --volumes/);
  });

  it('prints no entry when it is stopped, after cleaning up', async () => {
    const run = deps({ interrupted: () => run.calls.some((args) => args.includes('up')) });
    await expect(certify(options(), run.deps)).rejects.toThrow('Stopped');
    expect(run.calls.at(-1)).toContain('down');
    expect(run.lines.join('\n')).not.toContain('"migrates"');
  });

  it('has no data check for other add-ons, and keeps the stack’s tag form', async () => {
    const run = deps();
    expect(await certify(options('twenty', '2.71.1'), run.deps)).toMatchObject({
      images: { TWENTY_IMAGE: `twentycrm/twenty:v2.71.1@${DIGEST}` },
      migrates: true,
    });
    expect(run.lines).toContain('no data check for twenty');
    expect(run.calls).toEqual([]);
  });

  it('refuses an image without both platforms, before starting anything', async () => {
    const run = deps({ resolveIndex: async () => ({ digest: DIGEST, platforms: ['linux/amd64'] }) });
    await expect(certify(options(), run.deps)).rejects.toThrow('linux/arm64');
    expect(run.calls).toEqual([]);
  });

  it('refuses unknown add-ons, versions and stack releases', () => {
    for (const args of [['email', '1.0.0', '--stack', 'v0.3.25'], ['n8n', 'latest', '--stack', 'v0.3.25'], ['n8n', '2.50.16'], ['n8n', '2.50.16', '--stack', 'main']]) {
      expect(() => certifyOptions(args)).toThrow();
    }
  });
});
