import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StepFailed } from '../addonRunState';
import { checkN8nFolders, deleteN8nFolders, n8nDataLeft } from '../n8nData';
import { localStackFiles } from '../../stackHost/localStackHost';

let temp: string;
let root: string;

beforeEach(() => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-data-')));
  root = path.join(temp, 'stack');
  // What ensureAssistantDataDirs makes on every install, with or without n8n.
  fs.mkdirSync(path.join(root, 'data/n8n'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data/gptr/outputs'), { recursive: true });
});

afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

/** User content sits elsewhere, as `ASSISTANT_DATA_ROOT` allows: the overlay's binds don't follow it. */
const files = () => localStackFiles({ stackRoot: root, userContentRoot: () => path.join(temp, 'content') });
const at = (rel: string) => path.join(root, 'data', rel);
const write = (file: string, text = 'made up') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

it('the folders are the ones Boundary’s overlay binds over the stack’s volumes', () => {
  const overlay = fs.readFileSync(path.join(process.cwd(), 'resources/assistant/docker-compose.boundary.yml'), 'utf8');
  expect(overlay.match(/- \$\{BOUNDARY_ASSISTANT_DATA\}\/n8n:\/home\/node\/\.n8n$/gm)).toHaveLength(2);
  expect(overlay).toContain('- ${BOUNDARY_ASSISTANT_DATA}/gptr/outputs:/usr/src/app/outputs\n');
});

describe('n8nDataLeft', () => {
  it('is no for the empty folder every install has, and for a missing one', async () => {
    expect(await n8nDataLeft(files())).toBe(false);
    fs.rmSync(at('n8n'), { recursive: true });
    expect(await n8nDataLeft(files())).toBe(false);
  });

  it('is yes once n8n has written there', async () => {
    write(at('n8n/database.sqlite'));
    expect(await n8nDataLeft(files())).toBe(true);
  });

  it('ignores placeholder files', async () => {
    write(at('n8n/.gitkeep'));
    write(at('n8n/.DS_Store'));
    expect(await n8nDataLeft(files())).toBe(false);
  });

  it('is yes when the folder is there but can’t be read', async () => {
    const denied = { ...files(), list: () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) };
    expect(await n8nDataLeft(denied)).toBe(true);
  });
});

describe('deleteN8nFolders', () => {
  it('empties n8n’s folder and GPT Researcher’s reports, and keeps the bind sources and everything else', async () => {
    write(at('n8n/database.sqlite'));
    write(at('n8n/.cache/x'));
    write(at('n8n/binaryData/a/b'));
    write(at('gptr/outputs/report.md'));
    write(at('gptr/other'));
    write(at('hermes/config.yaml'));
    await deleteN8nFolders(files());
    expect(fs.readdirSync(at('n8n'))).toEqual([]);
    expect(fs.readdirSync(at('gptr/outputs'))).toEqual([]);
    expect(fs.existsSync(at('gptr/other'))).toBe(true);
    expect(fs.existsSync(at('hermes/config.yaml'))).toBe(true);
    expect(await n8nDataLeft(files())).toBe(false);
  });

  it('does nothing when the folders are missing', async () => {
    fs.rmSync(at(''), { recursive: true });
    await expect(deleteN8nFolders(files())).resolves.toBeUndefined();
  });

  it('unlinks a link inside the folder without following it', async () => {
    write(path.join(temp, 'elsewhere/keep'));
    fs.symlinkSync(path.join(temp, 'elsewhere'), at('n8n/nodes'));
    await deleteN8nFolders(files());
    expect(fs.readdirSync(at('n8n'))).toEqual([]);
    expect(fs.existsSync(path.join(temp, 'elsewhere/keep'))).toBe(true);
  });

  it.each([
    ['n8n’s folder, out of the data folder', 'n8n', '../../elsewhere'],
    ['n8n’s folder, to another folder in it', 'n8n', 'hermes'],
    ['a parent of the reports folder', 'gptr', '../../elsewhere'],
  ])('refuses and deletes nothing when a link replaces %s', async (_name, link, target) => {
    for (const dir of [path.join(temp, 'elsewhere'), at('hermes')]) {
      write(path.join(dir, 'keep'));
      write(path.join(dir, 'outputs/keep'));
    }
    write(at('n8n/database.sqlite'));
    fs.rmSync(at(link), { recursive: true });
    fs.symlinkSync(path.resolve(at(''), target), at(link));

    await expect(checkN8nFolders(files())).rejects.toBeInstanceOf(StepFailed);
    await expect(deleteN8nFolders(files())).rejects.toMatchObject({ step: 'delete-data', message: expect.stringContaining('link') });
    for (const dir of [path.join(temp, 'elsewhere'), at('hermes')]) {
      expect(fs.existsSync(path.join(dir, 'keep'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'outputs/keep'))).toBe(true);
    }
    if (link !== 'n8n') expect(fs.existsSync(at('n8n/database.sqlite'))).toBe(true);
  });

  it('fails the step when a file can’t be deleted', async () => {
    write(at('n8n/database.sqlite'));
    const denied = { ...files(), remove: () => Promise.reject(Object.assign(new Error('EACCES: denied'), { code: 'EACCES' })) };
    await expect(deleteN8nFolders(denied)).rejects.toMatchObject({ step: 'delete-data', message: expect.stringContaining('data/n8n') });
  });
});
