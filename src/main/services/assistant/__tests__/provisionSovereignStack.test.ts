import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { recordDebugLog } from '../../../__tests__/recordDebugLog';
import { resolveAssistantProjectRoot, resolveAssistantStackHome } from '../assistantPaths';
import {
  __test,
  clearHermesBootstrapForce,
  ensureSovereignProjectProvisioned,
  finishStackUpgrade,
  markHostSetupComplete,
  needsHermesBootstrapForce,
  pendingStackUpgrade,
  clearStackUpgradeResult,
  readStackUpgradeResult,
  removeStackUpgradeNeed,
  writeStackUpgradeResult,
  markImagesBuilt,
  needsImageBuild,
  readProvisionMarker,
  writeProvisionMarker,
  zipExtractCommand,
} from '../provisionSovereignStack';
import {
  BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE,
  SOVEREIGN_AGENT_STACK_REF,
  SOVEREIGN_AGENT_STACK_VERSION,
} from '../../../../shared/assistantStackConstants';

describe('provisionSovereignStack', () => {
  /** The fixture archive's bytes, zipped once for the file. No test writes to them. */
  let zipBytes: Buffer<ArrayBuffer>;
  let zipDir: string;

  beforeAll(() => {
    zipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-fixture-'));
    zipBytes = fs.readFileSync(buildFixtureZip(zipDir));
  });

  afterAll(() => {
    fs.rmSync(zipDir, { recursive: true, force: true });
  });

  /** Empty the userData stack home so each test provisions from scratch. */
  async function resetStackHome(): Promise<void> {
    const home = resolveAssistantStackHome();
    await fs.promises.rm(home, { recursive: true, force: true });
    await fs.promises.mkdir(home, { recursive: true });
  }

  /** Zip a minimal stack tree (base compose file and setup.sh) into `dir`. */
  function buildFixtureZip(dir: string): string {
    const tree = path.join(dir, 'sovereign-agent-stack-fixture');
    fs.mkdirSync(path.join(tree, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tree, BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE), 'services: {}\n');
    fs.writeFileSync(path.join(tree, 'scripts', 'setup.sh'), '#!/bin/bash\necho ok\n', {
      mode: 0o755,
    });
    const zipPath = path.join(dir, 'stack.zip');
    execFileSync('zip', ['-qr', zipPath, 'sovereign-agent-stack-fixture'], { cwd: dir });
    return zipPath;
  }

  it('asks for an image build once per tree', async () => {
    await resetStackHome();
    expect(needsImageBuild()).toBe(false);

    await writeProvisionMarker({ projectRef: 'old', hostSetupComplete: true });
    expect(needsImageBuild()).toBe(true);
    await markImagesBuilt();
    expect(needsImageBuild()).toBe(false);
    // Other marker writes keep it.
    await markHostSetupComplete();
    expect(needsImageBuild()).toBe(false);

    // A new tree (pin change) needs a build again.
    await writeProvisionMarker({ projectRef: 'new', hostSetupComplete: false });
    expect(needsImageBuild()).toBe(true);
  });

  it('extracts archive into project and writes provision marker', async () => {

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(zipBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/zip' },
      });
    });


    await resetStackHome();

    const root = await ensureSovereignProjectProvisioned({
      ref: SOVEREIGN_AGENT_STACK_REF,
      fetchImpl,
      archiveSha256: createHash('sha256').update(zipBytes).digest('hex'),
    });

    expect(root).toBe(resolveAssistantProjectRoot());
    expect(fs.existsSync(path.join(root, BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE))).toBe(true);
    expect(fs.existsSync(path.join(root, 'scripts', 'setup.sh'))).toBe(true);

    const marker = readProvisionMarker();
    expect(marker?.projectRef).toBe(SOVEREIGN_AGENT_STACK_REF);
    expect(marker?.hostSetupComplete).toBe(false);

    // Second call should skip download when marker matches.
    fetchImpl.mockClear();
    await ensureSovereignProjectProvisioned({
      ref: SOVEREIGN_AGENT_STACK_REF,
      fetchImpl,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an archive that does not match the pinned checksum', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(zipBytes, { status: 200 })
    ) as unknown as typeof fetch;
    await resetStackHome();

    // The pinned ref defaults to the pinned hash, which the fixture can't match.
    await expect(
      ensureSovereignProjectProvisioned({ ref: SOVEREIGN_AGENT_STACK_REF, fetchImpl })
    ).rejects.toThrow(/didn’t match its pinned checksum/);
    expect(fs.existsSync(resolveAssistantProjectRoot())).toBe(false);
  });

  it('moving to a new ref stops the stack and keeps data and secrets', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(zipBytes, { status: 200, headers: { 'Content-Type': 'application/zip' } })
    ) as unknown as typeof fetch;

    await resetStackHome();
    const root = await ensureSovereignProjectProvisioned({ ref: 'old-ref', fetchImpl });
    fs.mkdirSync(path.join(root, 'data', 'hermes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'hermes', 'state.db'), 'chats');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=keep\n');

    const beforeReplace = vi.fn(async () => undefined);
    await ensureSovereignProjectProvisioned({ ref: 'new-ref', fetchImpl, beforeReplace });

    expect(beforeReplace).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(root, 'data', 'hermes', 'state.db'), 'utf8')).toBe('chats');
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('SECRET=keep\n');
    expect(readProvisionMarker()).toMatchObject({ projectRef: 'new-ref', hostSetupComplete: false });
  });

  it('a pin move records where it came from until the upgrade hooks finish', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(zipBytes, { status: 200, headers: { 'Content-Type': 'application/zip' } })
    ) as unknown as typeof fetch;
    const v0317 = '3e11babf21f65ccff18d4f3dbaf72a4697a2da8f';

    await resetStackHome();
    // A fresh install owes no hooks.
    await ensureSovereignProjectProvisioned({ ref: v0317, fetchImpl, archiveSha256: null });
    expect(pendingStackUpgrade()).toBeNull();
    expect(readProvisionMarker()?.projectVersion).toBe('v0.3.17');
    await markHostSetupComplete();

    await ensureSovereignProjectProvisioned({ ref: 'next-ref', fetchImpl, archiveSha256: null });
    expect(pendingStackUpgrade()).toEqual({
      from: { ref: v0317, version: 'v0.3.17' },
      to: { ref: 'next-ref', version: null },
    });
    // A second move before the hooks ran keeps the first starting point.
    await ensureSovereignProjectProvisioned({ ref: SOVEREIGN_AGENT_STACK_REF, fetchImpl, archiveSha256: null });
    expect(pendingStackUpgrade()).toEqual({
      from: { ref: v0317, version: 'v0.3.17' },
      to: { ref: SOVEREIGN_AGENT_STACK_REF, version: SOVEREIGN_AGENT_STACK_VERSION },
    });
    // Unrelated marker writes keep it.
    await markHostSetupComplete();
    await markImagesBuilt();
    expect(pendingStackUpgrade()?.from.version).toBe('v0.3.17');

    await finishStackUpgrade({ hermesBootstrapForce: true });
    expect(pendingStackUpgrade()).toBeNull();
    expect(needsHermesBootstrapForce()).toBe(true);
    await markImagesBuilt();
    expect(needsHermesBootstrapForce()).toBe(true);
    await clearHermesBootstrapForce();
    expect(needsHermesBootstrapForce()).toBe(false);
    expect(readProvisionMarker()).toMatchObject({ projectRef: SOVEREIGN_AGENT_STACK_REF, projectVersion: SOVEREIGN_AGENT_STACK_VERSION });
  });

  it('keeps the upgrade result until it is cleared', async () => {
    await resetStackHome();
    expect(readStackUpgradeResult()).toBeNull();
    const result = {
      from: 'v0.3.17',
      to: 'v0.3.18',
      at: '2026-11-21T12:00:00.000Z',
      needsUser: [{ id: 'some-step', message: 'm', version: 'v0.3.18' }],
      notices: [] as Array<{ message: string; version: string }>,
    };
    writeStackUpgradeResult(result);
    expect(readStackUpgradeResult()).toEqual(result);
    clearStackUpgradeResult();
    expect(readStackUpgradeResult()).toBeNull();
    fs.writeFileSync(path.join(resolveAssistantStackHome(), '.upgrade-result.json'), 'not json');
    expect(readStackUpgradeResult()).toBeNull();
  });

  /** Makes the next write in place or to a temp file stop halfway, as a killed app would leave it. */
  function stopNextWriteHalfway(): void {
    const half = (data: unknown) => String(data).slice(0, String(data).length / 2);
    const write = fs.promises.writeFile.bind(fs.promises);
    const writeSync = fs.writeFileSync.bind(fs);
    const spies = [
      vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (file, data) => {
        await write(file, half(data));
        throw new Error('stopped halfway');
      }),
      vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file, data) => {
        writeSync(file, half(data));
        throw new Error('stopped halfway');
      }),
    ];
    onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
  }

  it('keeps the marker and its pending upgrade when a write stops halfway', async () => {
    await resetStackHome();
    await writeProvisionMarker({ projectRef: 'new', upgradeFrom: { ref: 'old', version: 'v0.3.18' } });
    const before = readProvisionMarker();
    stopNextWriteHalfway();
    await expect(markHostSetupComplete()).rejects.toThrow('stopped halfway');
    expect(readProvisionMarker()).toEqual(before);
    expect(pendingStackUpgrade()?.from).toEqual({ ref: 'old', version: 'v0.3.18' });
  });

  it('keeps the upgrade result when a write stops halfway', async () => {
    await resetStackHome();
    const result = {
      from: 'v0.3.17',
      to: 'v0.3.18',
      at: 'x',
      needsUser: [
        { id: 'one', message: 'm', version: 'v0.3.18' },
        { id: 'two', message: 'm', version: 'v0.3.18' },
      ],
      notices: [] as Array<{ message: string; version: string }>,
    };
    writeStackUpgradeResult(result);
    stopNextWriteHalfway();
    expect(() => removeStackUpgradeNeed('one')).toThrow('stopped halfway');
    expect(readStackUpgradeResult()).toEqual(result);
  });

  it.skipIf(process.platform === 'win32')('keeps the permissions the marker and the result already have', async () => {
    await resetStackHome();
    const result = { from: 'a', to: 'b', at: 'x', needsUser: [] as never[], notices: [] as never[] };
    await writeProvisionMarker({ projectRef: 'old' });
    writeStackUpgradeResult(result);
    const files = ['.provision.json', '.upgrade-result.json'].map((name) => path.join(resolveAssistantStackHome(), name));
    for (const file of files) fs.chmodSync(file, 0o600);
    await markHostSetupComplete();
    writeStackUpgradeResult(result);
    expect(files.map((file) => fs.statSync(file).mode & 0o777)).toEqual([0o600, 0o600]);
  });

  it('logs a marker that doesn’t parse, without its content, and nothing for a first install', async () => {
    await resetStackHome();
    const log = recordDebugLog();
    expect(readProvisionMarker()).toBeNull();
    expect(log).toEqual([]);

    const file = path.join(resolveAssistantStackHome(), '.provision.json');
    for (const [contents, reason] of [
      ['{"projectRef":"abc123", "hostSe', 'not_json'],
      ['{"hostSetupComplete":true,"provisionedAt":"abc123"}', 'no_project_ref'],
    ]) {
      fs.writeFileSync(file, contents);
      log.length = 0;
      expect(readProvisionMarker()).toBeNull();
      expect(log).toEqual([
        { area: 'assistant-stack', message: 'provision marker unusable', data: { reason, bytes: contents.length } },
      ]);
      expect(JSON.stringify(log)).not.toContain('abc123');
    }
  });

  it('gives a result saved without ids the Twenty id when its message names make crm-init', async () => {
    await resetStackHome();
    fs.writeFileSync(
      path.join(resolveAssistantStackHome(), '.upgrade-result.json'),
      JSON.stringify({
        from: 'v0.3.17',
        to: 'v0.3.18',
        at: 'x',
        needsUser: [
          { message: 'Once it is up, run make crm-init ROTATE=1, then make hermes-reload.', version: 'v0.3.18' },
          { message: 'Something else.', version: 'v0.3.18' },
          // Saved with an id, though an empty one, so the message decides nothing.
          { id: '', message: 'Run make crm-init.', version: 'v0.3.18' },
          'not an entry',
          { id: 'kept', message: 7 },
        ],
        notices: [{ message: 'A notice.' }, null],
      })
    );
    expect(readStackUpgradeResult()).toMatchObject({
      needsUser: [
        { id: 'twenty-crm-init' },
        { id: '', message: 'Something else.' },
        { id: '', message: 'Run make crm-init.' },
        { id: 'kept', message: '', version: '' },
      ],
      notices: [{ message: 'A notice.', version: '' }],
    });
  });

  it('drops one needs-you entry, and the whole result once nothing is left', async () => {
    await resetStackHome();
    const need = (id: string) => ({ id, message: id, version: 'v0.3.18' });
    writeStackUpgradeResult({
      from: 'v0.3.17',
      to: 'v0.3.18',
      at: 'x',
      needsUser: [need('twenty-crm-init'), need('other')],
      notices: [],
    });
    expect(removeStackUpgradeNeed('twenty-crm-init')?.needsUser).toEqual([need('other')]);
    expect(readStackUpgradeResult()?.needsUser).toEqual([need('other')]);
    expect(removeStackUpgradeNeed('other')).toBeNull();
    expect(readStackUpgradeResult()).toBeNull();
    expect(removeStackUpgradeNeed('other')).toBeNull();
  });

  it('keeps the notices after the last needs-you entry goes', async () => {
    await resetStackHome();
    const notices = [{ message: 'n', version: 'v0.3.18' }];
    writeStackUpgradeResult({
      from: 'v0.3.17',
      to: 'v0.3.18',
      at: 'x',
      needsUser: [{ id: 'twenty-crm-init', message: 'm', version: 'v0.3.18' }],
      notices,
    });
    expect(removeStackUpgradeNeed('twenty-crm-init')).toMatchObject({ needsUser: [], notices });
  });

  it('a marker from before projectVersion maps a pinned ref to its release', async () => {
    await resetStackHome();
    fs.writeFileSync(
      path.join(resolveAssistantStackHome(), '.provision.json'),
      JSON.stringify({ projectRef: '1e50da5658ad0d529f0e39fefe51b23a73e02c75', hostSetupComplete: true })
    );
    fs.mkdirSync(resolveAssistantProjectRoot(), { recursive: true });
    fs.writeFileSync(path.join(resolveAssistantProjectRoot(), BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE), 'services: {}\n');
    const fetchImpl = vi.fn(
      async () => new Response(zipBytes, { status: 200, headers: { 'Content-Type': 'application/zip' } })
    ) as unknown as typeof fetch;
    await ensureSovereignProjectProvisioned({ ref: SOVEREIGN_AGENT_STACK_REF, fetchImpl, archiveSha256: null });
    expect(pendingStackUpgrade()?.from).toEqual({ ref: '1e50da5658ad0d529f0e39fefe51b23a73e02c75', version: 'v0.3.16' });
  });

  it('leaves everything in place when the stack can’t be stopped', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(zipBytes, { status: 200, headers: { 'Content-Type': 'application/zip' } })
    ) as unknown as typeof fetch;

    await resetStackHome();
    const root = await ensureSovereignProjectProvisioned({ ref: 'old-ref', fetchImpl });
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'state.db'), 'chats');

    await expect(
      ensureSovereignProjectProvisioned({
        ref: 'new-ref',
        fetchImpl,
        beforeReplace: async () => {
          throw new Error('Docker is not running');
        },
      })
    ).rejects.toThrow(/Couldn’t stop the agent stack/);
    expect(fs.readFileSync(path.join(root, 'data', 'state.db'), 'utf8')).toBe('chats');
    expect(readProvisionMarker()?.projectRef).toBe('old-ref');
  });

  it('puts the old tree and its data back when the upgrade fails part-way', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(zipBytes, { status: 200 })
    ) as unknown as typeof fetch;

    await resetStackHome();
    const root = await ensureSovereignProjectProvisioned({ ref: 'old-ref', fetchImpl });
    fs.mkdirSync(path.join(root, 'data', 'hermes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'hermes', 'state.db'), 'chats');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=keep\n');

    // data/ has moved into the new tree by the time carrying .env over fails.
    const realRename = fs.promises.rename.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).includes('.staging-') && String(to).endsWith(`${path.sep}.env`)) {
        throw new Error('simulated rename failure');
      }
      return realRename(from, to);
    });
    await expect(
      ensureSovereignProjectProvisioned({ ref: 'new-ref', fetchImpl, beforeReplace: async () => {} })
    ).rejects.toThrow(/simulated rename failure/);
    spy.mockRestore();

    const home = resolveAssistantStackHome();
    expect(fs.readFileSync(path.join(root, 'data', 'hermes', 'state.db'), 'utf8')).toBe('chats');
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('SECRET=keep\n');
    expect(fs.existsSync(path.join(home, 'project.previous'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.upgrade.json'))).toBe(false);
    expect(fs.readdirSync(home).some((n) => n.startsWith('.staging-'))).toBe(false);
    expect(readProvisionMarker()?.projectRef).toBe('old-ref');
  });

  it('keeps the new tree for the next launch when a failed upgrade can’t be undone', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(zipBytes, { status: 200 })
    ) as unknown as typeof fetch;

    await resetStackHome();
    const root = await ensureSovereignProjectProvisioned({ ref: 'old-ref', fetchImpl });
    fs.mkdirSync(path.join(root, 'data', 'hermes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'hermes', 'state.db'), 'chats');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=keep\n');

    const realRename = fs.promises.rename.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      const src = String(from);
      if (String(to).includes('.staging-') && String(to).endsWith(`${path.sep}.env`)) {
        throw new Error('simulated rename failure');
      }
      if (src.includes('.staging-') && src.endsWith(`${path.sep}data`)) {
        throw new Error('simulated undo failure');
      }
      return realRename(from, to);
    });
    await expect(
      ensureSovereignProjectProvisioned({ ref: 'new-ref', fetchImpl, beforeReplace: async () => {} })
    ).rejects.toThrow(/couldn’t undo/);
    spy.mockRestore();

    const home = resolveAssistantStackHome();
    expect(fs.readdirSync(home).some((n) => n.startsWith('.staging-'))).toBe(true);

    // Next launch: the interrupted swap is finished with data/, then the upgrade runs.
    await ensureSovereignProjectProvisioned({ ref: 'new-ref', fetchImpl, beforeReplace: async () => {} });
    expect(fs.readFileSync(path.join(root, 'data', 'hermes', 'state.db'), 'utf8')).toBe('chats');
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('SECRET=keep\n');
    expect(fs.readdirSync(home).some((n) => n.startsWith('.staging-'))).toBe(false);
    expect(readProvisionMarker()?.projectRef).toBe('new-ref');
  });

  it('reports download percent when Content-Length is present', async () => {
    const half = Math.ceil(zipBytes.length / 2);
    const messages: string[] = [];

    const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sas-dl-')), 'out.zip');

    // Like global fetch: the body is a web ReadableStream. Moving the clock 300 ms between
    // chunks lets the 250 ms progress throttle pass.
    const fetchImpl = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(zipBytes.subarray(0, half));
          // Let the first chunk reach the counter before the clock moves.
          await new Promise((resolve) => setImmediate(resolve));
          vi.setSystemTime(Date.now() + 300);
          controller.enqueue(zipBytes.subarray(half));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Length': String(zipBytes.length) },
      });
    }) as unknown as typeof fetch;

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await __test.downloadArchive('https://example.test/stack.zip', dest, fetchImpl, (m) =>
        messages.push(m)
      );
    } finally {
      vi.useRealTimers();
    }

    expect(fs.readFileSync(dest).equals(zipBytes)).toBe(true);
    // The first chunk reports at once; the second, 300 ms later, passes the throttle and caps
    // at 99% until the file is written.
    const firstPercent = Math.round((half / zipBytes.length) * 100);
    expect(messages).toEqual([
      `Downloading archive ${firstPercent}%`,
      'Downloading archive 99%',
      'Downloading archive 100%',
    ]);
    fs.rmSync(path.dirname(dest), { recursive: true, force: true });
  });
  describe('zipExtractCommand', () => {
    it('uses unzip outside Windows', () => {
      expect(zipExtractCommand('/t/stack.zip', '/t/extract', 'linux', {})).toEqual({
        file: 'unzip',
        args: ['-q', '-o', '/t/stack.zip', '-d', '/t/extract'],
      });
    });

    it("uses System32's tar.exe on Windows, not whichever tar is on Path", () => {
      expect(
        zipExtractCommand('C:\\t\\stack.zip', 'C:\\t\\extract', 'win32', { SystemRoot: 'D:\\Win' })
      ).toEqual({
        file: 'D:\\Win\\System32\\tar.exe',
        args: ['-xf', 'C:\\t\\stack.zip', '-C', 'C:\\t\\extract'],
      });
      expect(zipExtractCommand('a.zip', 'out', 'win32', {}).file).toBe('C:\\Windows\\System32\\tar.exe');
    });

    // macOS's tar is bsdtar, like Windows' tar.exe, so the Windows arguments can run here.
    it.runIf(process.platform === 'darwin')('bsdtar with the Windows arguments unpacks the archive', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-bsdtar-'));
      try {
        const zipPath = path.join(dir, 'stack.zip');
        fs.writeFileSync(zipPath, zipBytes);
        const out = path.join(dir, 'extract');
        fs.mkdirSync(out);
        const { args } = zipExtractCommand(zipPath, out, 'win32', {});
        execFileSync('tar', args);
        const tree = path.join(out, 'sovereign-agent-stack-fixture');
        expect(fs.existsSync(path.join(tree, BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE))).toBe(true);
        expect(fs.readFileSync(path.join(tree, 'scripts', 'setup.sh'), 'utf8')).toContain('echo ok');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
