import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureAddonMountSources,
  ensureOpenCodeConfigFile,
  migrateOpenCodeGptrEntry,
  removeIncompleteHermesProfiles,
  resolveAssistantDataRoot,
  resolveAssistantUserContentRoot,
} from '../assistantPaths';

describe('resolveAssistantUserContentRoot', () => {
  const temps: string[] = [];

  afterEach(() => {
    for (const dir of temps.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function tmpProject(env?: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-assistant-data-'));
    temps.push(dir);
    if (env != null) {
      fs.writeFileSync(path.join(dir, '.env'), env, 'utf8');
    }
    return dir;
  }

  it('falls back to {projectRoot}/data when .env is missing', () => {
    const root = tmpProject();
    expect(resolveAssistantUserContentRoot(root)).toBe(path.join(root, 'data'));
    expect(resolveAssistantDataRoot(root)).toBe(path.join(root, 'data'));
  });

  it('treats ./data as the repo data tree', () => {
    const root = tmpProject('ASSISTANT_DATA_ROOT=./data\n');
    expect(resolveAssistantUserContentRoot(root)).toBe(path.join(root, 'data'));
  });

  it('honors an absolute ASSISTANT_DATA_ROOT', () => {
    const root = tmpProject('ASSISTANT_DATA_ROOT=/Users/you/AssistantData\n');
    expect(resolveAssistantUserContentRoot(root)).toBe(
      path.resolve('/Users/you/AssistantData')
    );
    expect(resolveAssistantDataRoot(root)).toBe(path.join(root, 'data'));
  });

  it('expands ~/AssistantData', () => {
    const root = tmpProject('ASSISTANT_DATA_ROOT=~/AssistantData\n');
    expect(resolveAssistantUserContentRoot(root)).toBe(
      path.join(os.homedir(), 'AssistantData')
    );
  });

  it('resolves a relative root against the project checkout', () => {
    const root = tmpProject('ASSISTANT_DATA_ROOT=../AssistantData\n');
    expect(resolveAssistantUserContentRoot(root)).toBe(
      path.resolve(root, '../AssistantData')
    );
  });

  it('ignores an empty ASSISTANT_DATA_ROOT', () => {
    const root = tmpProject('ASSISTANT_DATA_ROOT=\nFOO=1\n');
    expect(resolveAssistantUserContentRoot(root)).toBe(path.join(root, 'data'));
  });
});

describe('removeIncompleteHermesProfiles', () => {
  const temps: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of temps.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function dataRootWithStubs(): string {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-hermes-profiles-'));
    temps.push(dataRoot);
    fs.mkdirSync(path.join(dataRoot, 'hermes', 'profiles', 'api-server', 'memories'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(dataRoot, 'hermes', 'profiles', 'browser', 'memories'), {
      recursive: true,
    });
    return dataRoot;
  }

  function errno(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`${code}: rmdir`), { code });
  }

  it('removes stubs and keeps profiles that have config.yaml', async () => {
    const dataRoot = dataRootWithStubs();
    fs.writeFileSync(path.join(dataRoot, 'hermes', 'profiles', 'api-server', 'config.yaml'), '');

    await expect(removeIncompleteHermesProfiles(dataRoot)).resolves.toEqual(['browser']);
    expect(fs.existsSync(path.join(dataRoot, 'hermes', 'profiles', 'api-server'))).toBe(true);
    expect(fs.existsSync(path.join(dataRoot, 'hermes', 'profiles', 'browser'))).toBe(false);
  });

  it('retries a stub whose delete is briefly refused', async () => {
    const dataRoot = dataRootWithStubs();
    const realRm = fs.promises.rm.bind(fs.promises);
    let refusals = 2;
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, opts) => {
      if (String(target).endsWith('browser') && refusals-- > 0) throw errno('EACCES');
      return realRm(target, opts);
    });

    await expect(removeIncompleteHermesProfiles(dataRoot, { retryDelayMs: 0 })).resolves.toEqual([
      'api-server',
      'browser',
    ]);
    expect(fs.existsSync(path.join(dataRoot, 'hermes', 'profiles', 'browser'))).toBe(false);
  });

  it('leaves a stub in place instead of throwing when it stays undeletable', async () => {
    const dataRoot = dataRootWithStubs();
    const realRm = fs.promises.rm.bind(fs.promises);
    const rm = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, opts) => {
      if (String(target).endsWith('browser')) throw errno('EACCES');
      return realRm(target, opts);
    });

    await expect(removeIncompleteHermesProfiles(dataRoot, { retryDelayMs: 0 })).resolves.toEqual([
      'api-server',
    ]);
    expect(rm.mock.calls.filter(([target]) => String(target).endsWith('browser'))).toHaveLength(5);
    expect(fs.existsSync(path.join(dataRoot, 'hermes', 'profiles', 'browser'))).toBe(true);
  });

  it('does not retry errors that are not transient', async () => {
    const dataRoot = dataRootWithStubs();
    const rm = vi.spyOn(fs.promises, 'rm').mockRejectedValue(errno('EROFS'));

    await expect(removeIncompleteHermesProfiles(dataRoot, { retryDelayMs: 0 })).resolves.toEqual([]);
    expect(rm).toHaveBeenCalledTimes(2);
  });
});

describe('ensureAddonMountSources', () => {
  it('creates the add-on folders the core bootstraps mount, owner-only, and keeps what is there', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-mounts-'));
    try {
      fs.mkdirSync(path.join(root, 'addons', 'twenty', 'instances'), { recursive: true });
      fs.writeFileSync(path.join(root, 'addons', 'twenty', 'instances', 'main.json'), '{}');
      await ensureAddonMountSources(root);
      for (const sub of [
        'addons/twenty/secrets',
        'addons/actual/instances',
        'addons/actual/secrets',
        'addons/email/config',
        'addons/email/instances',
        'addons/email/secrets',
        // Stack v0.3.24 mounts addons/email-alias on both bootstraps.
        'addons/email-alias',
        'addons/email-alias/instances',
        'addons/email-alias/secrets',
        // Stack v0.3.15 mounts addons/caldav on both bootstraps.
        'addons/caldav',
        'addons/caldav/instances',
        'addons/caldav/secrets',
      ]) {
        expect(fs.statSync(path.join(root, sub)).mode & 0o777).toBe(0o700);
      }
      expect(fs.readFileSync(path.join(root, 'addons', 'twenty', 'instances', 'main.json'), 'utf8')).toBe('{}');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('ensureAddonMountSources creates the email folders at 0700', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-mounts-email-'));
    try {
      await ensureAddonMountSources(root);
      for (const sub of ['config', 'instances', 'secrets']) {
        expect(fs.statSync(path.join(root, 'addons', 'email', sub)).mode & 0o777).toBe(0o700);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

/** The gptr entry of the stack's `opencode/opencode.json`: v0.3.22 (SSE) and v0.3.23 (/mcp). */
const GPTR_SSE = { type: 'sse', url: 'http://gptr-mcp:8000/sse', enabled: true, timeout: 300000 };
const GPTR_HTTP = { type: 'remote', url: 'http://gptr-mcp:8000/mcp', enabled: true, timeout: 300000 };
const SEARXNG = { type: 'remote', url: 'http://mcp-searxng:3000/mcp', enabled: true, timeout: 10000 };

function openCodeConfig(gptr: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ model: 'local/m', mcp: { searxng: SEARXNG, gptr, ...extra } }, null, 2);
}

describe('migrateOpenCodeGptrEntry', () => {
  it('moves the SSE gptr entry to /mcp when the template has it, keeping the rest', () => {
    const out = migrateOpenCodeGptrEntry(
      openCodeConfig({ ...GPTR_SSE, timeout: 600000 }, { mine: { type: 'sse', url: 'http://x/sse' } }),
      openCodeConfig(GPTR_HTTP)
    );
    expect(JSON.parse(out ?? 'null')).toEqual({
      model: 'local/m',
      mcp: {
        searxng: SEARXNG,
        gptr: { ...GPTR_HTTP, timeout: 600000 },
        mine: { type: 'sse', url: 'http://x/sse' },
      },
    });
  });

  it('leaves the file alone on a v0.3.22 template, whose gptr-mcp serves no /mcp', () => {
    expect(migrateOpenCodeGptrEntry(openCodeConfig(GPTR_SSE), openCodeConfig(GPTR_SSE))).toBeNull();
  });

  it('leaves an entry already moved, or pointed elsewhere by the user, alone', () => {
    expect(migrateOpenCodeGptrEntry(openCodeConfig(GPTR_HTTP), openCodeConfig(GPTR_HTTP))).toBeNull();
    expect(
      migrateOpenCodeGptrEntry(
        openCodeConfig({ type: 'sse', url: 'http://elsewhere:9000/sse' }),
        openCodeConfig(GPTR_HTTP)
      )
    ).toBeNull();
    expect(migrateOpenCodeGptrEntry('{ not json', openCodeConfig(GPTR_HTTP))).toBeNull();
    expect(migrateOpenCodeGptrEntry(JSON.stringify({ model: 'x' }), openCodeConfig(GPTR_HTTP))).toBeNull();
  });
});

describe('ensureOpenCodeConfigFile', () => {
  const temps: string[] = [];

  afterEach(() => {
    for (const dir of temps.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function tmpStack(template: string | null): { root: string; dataRoot: string; stub: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-opencode-config-'));
    temps.push(root);
    fs.mkdirSync(path.join(root, 'opencode'));
    if (template !== null) fs.writeFileSync(path.join(root, 'opencode', 'opencode.json'), template);
    const dataRoot = path.join(root, 'data');
    return { root, dataRoot, stub: path.join(dataRoot, 'opencode', 'opencode.local.json') };
  }

  it('prefers the checkout’s own opencode.local.json and leaves it to setup.sh', async () => {
    const { root, dataRoot } = tmpStack(openCodeConfig(GPTR_HTTP));
    const local = path.join(root, 'opencode', 'opencode.local.json');
    fs.writeFileSync(local, openCodeConfig(GPTR_SSE));
    expect(await ensureOpenCodeConfigFile(root, dataRoot)).toBe(local);
    expect(JSON.parse(fs.readFileSync(local, 'utf8')).mcp.gptr).toEqual(GPTR_SSE);
  });

  it('migrates Boundary’s stub once the checkout’s template moves to /mcp', async () => {
    const { root, dataRoot, stub } = tmpStack(openCodeConfig(GPTR_HTTP));
    fs.mkdirSync(path.dirname(stub), { recursive: true });
    fs.writeFileSync(stub, openCodeConfig(GPTR_SSE));
    expect(await ensureOpenCodeConfigFile(root, dataRoot)).toBe(stub);
    expect(JSON.parse(fs.readFileSync(stub, 'utf8')).mcp.gptr).toEqual(GPTR_HTTP);
  });

  it('keeps Boundary’s SSE stub on a v0.3.22 checkout', async () => {
    const { root, dataRoot, stub } = tmpStack(openCodeConfig(GPTR_SSE));
    fs.mkdirSync(path.dirname(stub), { recursive: true });
    const before = openCodeConfig(GPTR_SSE);
    fs.writeFileSync(stub, before);
    await ensureOpenCodeConfigFile(root, dataRoot);
    expect(fs.readFileSync(stub, 'utf8')).toBe(before);
  });

  it('writes the 2.x gptr entry when the checkout has no template', async () => {
    const { root, dataRoot, stub } = tmpStack(null);
    await ensureOpenCodeConfigFile(root, dataRoot);
    expect(JSON.parse(fs.readFileSync(stub, 'utf8')).mcp.gptr).toEqual(GPTR_HTTP);
  });
});
