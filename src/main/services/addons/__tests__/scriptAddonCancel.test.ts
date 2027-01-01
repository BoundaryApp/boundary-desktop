import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddonFit } from '../../../../shared/addonFit';
import { ADDON_LOCK_WAIT_MS, enableAddon, type AddonRunOptions, type AddonScriptOutcome, type EnableOptions, type PlainOutcome } from '../addonScript';
import { createBitwardenInstaller, type BitwardenInstallerDeps } from '../bitwardenInstaller';
import { createBuiltinAddonInstaller, createBuiltinAddonService } from '../builtinAddons';
import { createEmailAliasInstaller, createEmailAliasService } from '../emailAliasInstaller';
import { createEmailInstaller, type EmailInstallerDeps } from '../emailInstaller';
import type { ScriptAddonRuns } from '../scriptAddonInstaller';
import { createVikunjaService } from '../vikunjaAddon';
import { createVikunjaInstaller } from '../vikunjaInstaller';
import { addonDone, scriptError } from './addonShOutput';
import { createTestAddonRuns, gate } from './addonRunsFake';

// Cancel during Get, and Undo while another addon.sh holds the stack's lock, for every add-on on
// the shared script installer. The fake follows the pinned stack, v0.3.25:
// - scripts/addon.sh cmd_enable: SIGTERM stops the step's process tree, `rollback` writes the
//   flags back as they were and stops the services when the add-on was off, and the last line is
//   a command_failed error, "stopped by SIGTERM". From the last step on nothing is rolled back,
//   and a script that has printed `done` leaves the add-on on whatever the signal says.
// - scripts/lib/stack-lock.sh: a held lock is `busy` at once, or after STACK_LOCK_TIMEOUT seconds
//   (`lockWaitMs`) when it isn't freed before that. `disable` takes the same lock.

const fits: AddonFit = { verdict: 'ok', memory: 'ok', disk: 'ok', port: 'ok', freeMiB: 4096, suggestedEngineMiB: null };
const FLAGS = {
  vikunja: 'VIKUNJA_MCP_ENABLED',
  n8n: 'AUTOMATION_ENABLED',
  lightrag: 'LIGHTRAG_MCP_ENABLED',
  bitwarden: 'BITWARDEN_ENABLED',
  email: 'EMAIL_ENABLED',
  'email-alias': 'EMAIL_ALIAS_ENABLED',
} as const;
type ScriptId = keyof typeof FLAGS;
const IDS = Object.keys(FLAGS) as ScriptId[];

let root: string;
let id: ScriptId;
let calls: string[];
let options: Array<AddonRunOptions | undefined>;
let after: string[];
/** Holds `enable` at its start step until opened. */
let block: ReturnType<typeof gate> | null;
/** `enable` prints done although it was told to stop. */
let tooLate: boolean;
let enableFails: AddonScriptOutcome | null;
let disableFails: AddonScriptOutcome | null;
/** When the lock another addon.sh holds is freed (fake clock), or null for a free lock. */
let lockedUntil: number | null;

const setFlag = (on: boolean) => fs.writeFileSync(path.join(root, '.env'), `${FLAGS[id]}=${on ? 1 : 0}\n`);
const enabled = () => fs.readFileSync(path.join(root, '.env'), 'utf8').includes(`${FLAGS[id]}=1`);

async function takeLock(waitMs = 0): Promise<AddonScriptOutcome | null> {
  if (lockedUntil === null) return null;
  const left = lockedUntil - Date.now();
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(left, waitMs))));
  return left > waitMs ? scriptError('busy', 'another add-on change is running (pid 67161)') : null;
}

async function run(_script: string, args: string[], opts?: AddonRunOptions): Promise<AddonScriptOutcome> {
  calls.push(args[0]!);
  options.push(opts);
  const busy = await takeLock(opts?.lockWaitMs);
  if (busy) return busy;
  if (args[0] === 'enable') {
    opts?.onLine?.({ phase: 'setup', step: 'start', status: 'running' });
    const was = enabled();
    setFlag(true);
    if (block) {
      block.arrive();
      await block.wait;
    }
    if (enableFails) return enableFails;
    if (opts?.signal?.aborted && !tooLate) {
      setFlag(was);
      return scriptError('command_failed', 'stopped by SIGTERM', { step: 'start' });
    }
    return addonDone(id, 'enable');
  }
  if (args[0] === 'disable') {
    if (disableFails) return disableFails;
    setFlag(false);
    return addonDone(id, 'disable');
  }
  throw new Error(`unexpected addon.sh ${args.join(' ')}`);
}

type Installer = ScriptAddonRuns & { install(account: string): Promise<void> };

function build(store: RunStore = memoryStore(), ready = true) {
  const host = createTestAddonRuns(store, { ready });
  const paths = () => ({ root, dataRoot: path.join(root, 'data') });
  const log = (): void => undefined;
  const plain = async (args: string[], opts: Omit<AddonRunOptions, 'onLine'> = {}): Promise<PlainOutcome> => {
    calls.push(`${args[0]} ${JSON.stringify(opts.input)}`);
    return { code: 0, stdout: '[]', stderrTail: [] };
  };
  const base = {
    run,
    paths,
    log,
    runs: host.runs,
    checkFit: async () => fits,
    isLocalStack: () => false,
    exclusive: <T,>(work: () => Promise<T>) => work(),
  };
  const hook = (name: string) => async (): Promise<void> => void after.push(name);
  const hooks = { afterEnable: hook('enable'), afterDisable: hook('disable'), afterChange: hook('change'), forgetVersion: hook('forget version'), atOfferedVersion: <T,>(work: () => Promise<T>) => work() };
  // Bitwarden's and email's services do more than `enable`; the Get path uses only these two.
  const service = { enable: (o?: EnableOptions) => enableAddon({ run, log }, id, o), refresh: async (): Promise<void> => undefined };
  /** Only email's Get takes the account. */
  const plainGet = <T extends { install(): Promise<void> }>(made: T) => ({ ...made, install: () => made.install() });
  let installer: Installer;
  if (id === 'vikunja') {
    installer = plainGet(createVikunjaInstaller({ ...base, ...hooks, plain, service: createVikunjaService({ paths, run, plain, log }) }));
  } else if (id === 'n8n' || id === 'lightrag') {
    installer = plainGet(createBuiltinAddonInstaller(id, id, { ...base, ...hooks, service: createBuiltinAddonService(id, { paths, run, log }) }));
  } else if (id === 'email-alias') {
    installer = plainGet(createEmailAliasInstaller({ ...base, service: createEmailAliasService({ paths, run, log }) }));
  } else if (id === 'bitwarden') {
    installer = plainGet(createBitwardenInstaller({ ...base, service } as unknown as BitwardenInstallerDeps));
  } else {
    installer = createEmailInstaller({ ...base, service } as unknown as EmailInstallerDeps);
  }
  return { host, installer };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Get, with Cancel pressed while `enable` is at its start step. */
async function cancelDuringStart(built = build()) {
  block = gate();
  const get = built.installer.install('me');
  await block.reached;
  await flush();
  await built.host.runs.progress()!.settled();
  built.installer.cancel();
  block.open();
  await get;
  return built;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'script-addon-'));
  id = 'vikunja';
  setFlag(false);
  calls = [];
  options = [];
  after = [];
  block = null;
  tooLate = false;
  enableFails = null;
  disableFails = null;
  lockedUntil = null;
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each(IDS)('Cancel during %s’s start step', (which) => {
  beforeEach(() => {
    id = which;
    fs.rmSync(path.join(root, '.env'));
    setFlag(false);
  });

  it('stops the script, turns the add-on off and ends cancelled', async () => {
    const { installer } = await cancelDuringStart();
    expect(options[0]?.signal?.aborted).toBe(true);
    expect(calls).toEqual(['enable', 'disable']);
    expect(enabled()).toBe(false);
    expect(installer.snapshot()).toMatchObject({ cancelled: true, done: true });
    expect(installer.snapshot()?.error).toBeUndefined();
    expect(after).not.toContain('enable');
  });

  it('turns the add-on off when enable had already finished', async () => {
    tooLate = true;
    const { installer } = await cancelDuringStart();
    expect(calls).toEqual(['enable', 'disable']);
    expect(enabled()).toBe(false);
    expect(installer.snapshot()).toMatchObject({ cancelled: true, done: true });
  });

  it('a rollback that fails ends in a failure that says so, and Undo works after it', async () => {
    tooLate = true;
    disableFails = scriptError('compose_failed', 'docker compose stop failed', { step: 'stop', logTail: ['no such engine'] });
    const { installer } = await cancelDuringStart();
    const failed = installer.snapshot()!;
    expect(failed.cancelled).toBeUndefined();
    expect(failed.done).toBe(false);
    expect(failed.error?.message).toMatch(/^Cancelled, but .+ couldn’t be turned off again: compose_failed: docker compose stop failed$/);
    expect(failed.error?.logTail).toEqual(['no such engine']);
    disableFails = null;
    await installer.undo();
    expect(enabled()).toBe(false);
    expect(installer.snapshot()).toBeNull();
  });

  it('leaves an add-on that was on before the Get on, and doesn’t stop its script', async () => {
    setFlag(true);
    const { installer } = await cancelDuringStart();
    expect(options[0]?.signal).toBeUndefined();
    expect(calls).toEqual(['enable']);
    expect(enabled()).toBe(true);
    // Nothing was undone, so the card says it is installed rather than cancelled.
    expect(installer.snapshot()).toMatchObject({ done: true });
    expect(installer.snapshot()?.cancelled).toBeUndefined();
  });
});

describe('Cancel during Get', () => {
  it('shows a failed enable on an add-on that was on before as a failure, not as a cancel', async () => {
    setFlag(true);
    enableFails = scriptError('compose_failed', 'docker compose up failed', { step: 'start' });
    const { installer } = await cancelDuringStart();
    expect(calls).toEqual(['enable']);
    expect(installer.snapshot()?.cancelled).toBeUndefined();
    expect(installer.snapshot()?.error).toMatchObject({ step: 'start', message: 'compose_failed: docker compose up failed' });
  });

  it('syncs agents the way Undo does after Todo lists is turned off again', async () => {
    await cancelDuringStart();
    expect(after).toEqual(['disable']);
  });

  it('knows after a relaunch that this Get turned the add-on on', async () => {
    const store = memoryStore();
    const first = build(store);
    block = gate();
    void first.installer.install('me');
    await block.reached;
    await flush();
    first.host.runs.suspendForQuit();
    // The script outlived Boundary and finished: the flag is on before the second launch.
    expect(enabled()).toBe(true);

    const second = build(store);
    calls = [];
    block = gate();
    second.host.runs.open();
    await block.reached;
    await flush();
    await second.host.runs.progress()!.settled();
    second.installer.cancel();
    block.open();
    await second.host.runs.settled();
    expect(calls).toEqual(['enable', 'disable']);
    expect(enabled()).toBe(false);
    expect(second.installer.snapshot()).toMatchObject({ cancelled: true, done: true });
  });

  it('a cancel while a cut-off Get waits for the stack says it may be partly set up and offers Undo', async () => {
    const store = memoryStore();
    const first = build(store);
    block = gate();
    void first.installer.install('me');
    await block.reached;
    await flush();
    first.host.runs.suspendForQuit();

    const second = build(store, false);
    second.host.runs.open();
    await second.host.runs.settled();
    second.installer.cancel();
    await second.host.runs.settled();
    const shown = second.installer.snapshot()!;
    expect(shown.cancelled).toBeUndefined();
    expect(shown.error?.message).toMatch(/may be partly set up/);
    block = null;
    await second.installer.undo();
    expect(enabled()).toBe(false);
    expect(second.installer.snapshot()).toBeNull();
  });
});

describe('with a remote list store connected', () => {
  const withStores = (localOn: boolean) => {
    const dir = path.join(root, 'addons', 'vikunja');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'addon.json'), JSON.stringify({ instances: {} }));
    const instances = path.join(root, 'data', 'addons', 'vikunja', 'instances');
    fs.mkdirSync(instances, { recursive: true });
    fs.writeFileSync(path.join(instances, 'team.json'), JSON.stringify({ url: 'https://todos.example.com' }));
    fs.writeFileSync(path.join(root, '.env'), `VIKUNJA_MCP_ENABLED=1\nVIKUNJA_LOCAL_ENABLED=${localOn ? 1 : 0}\n`);
  };

  it('a cancelled Run on this Mac turns only this Mac’s server off again', async () => {
    withStores(false);
    const { installer } = await cancelDuringStart();
    expect(calls).toEqual(['configure {"local":true}', 'enable', 'configure {"local":false}', 'enable']);
    expect(enabled()).toBe(true);
    expect(after).toEqual(['change']);
    expect(installer.snapshot()).toMatchObject({ cancelled: true, done: true });
  });
});

describe('while a leftover addon.sh holds the lock', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    setFlag(true);
  });

  /** Runs `work` with the lock freed after `ms`, moving the clock until it ends. */
  async function whileLocked(ms: number, work: () => Promise<void>): Promise<Error | null> {
    lockedUntil = Date.now() + ms;
    const before = calls.length;
    const ended = work().then(
      (): null => null,
      (error: Error) => error
    );
    let settled = false;
    void ended.then(() => (settled = true));
    // The clock moves only once the script has asked for the lock.
    while (calls.length === before) await flush();
    while (!settled) {
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();
    }
    return ended;
  }

  it('Undo waits for it and then turns the add-on off', async () => {
    const { installer } = build();
    expect(await whileLocked(143_000, () => installer.undo())).toBeNull();
    expect(enabled()).toBe(false);
  });

  it('Undo gives up at the limit with a line that says what to do, and a second Undo works', async () => {
    const { installer } = build();
    const error = await whileLocked(ADDON_LOCK_WAIT_MS + 60_000, () => installer.undo());
    expect(error?.message).toBe('Todo lists: another add-on change is still running on the agent stack. Try again when it finishes.');
    expect(enabled()).toBe(true);
    lockedUntil = null;
    await installer.undo();
    expect(enabled()).toBe(false);
  });

  it('Turn off and Turn on wait for it too', async () => {
    const { installer } = build();
    expect(await whileLocked(60_000, () => installer.turnOff())).toBeNull();
    expect(enabled()).toBe(false);
    expect(await whileLocked(60_000, () => installer.start())).toBeNull();
    expect(enabled()).toBe(true);
  });

  it('a Get resumed after a relaunch waits for the script the last launch started', async () => {
    setFlag(false);
    const { installer } = build();
    expect(await whileLocked(60_000, () => installer.install('me'))).toBeNull();
    expect(installer.snapshot()).toMatchObject({ done: true });
  });
});
