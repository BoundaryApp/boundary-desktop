/**
 * Stack contract: `hermes profile delete <name> --yes`, sent through `cli.exec` on the gateway
 * socket, deletes an agent's profile while its gateway is running, and nothing writes the folder
 * back. Runs only under `bun run test:stack`.
 *
 * By default it runs in a throwaway container of the pinned image (standInGateway.ts), which needs
 * no running stack. With BOUNDARY_STACK_WRITES=1 it runs on the stack `test:stack` points at
 * instead, where it creates and deletes one profile, `bt-delete-<random>`.
 *
 * Boundary's own session dials the gateway, creates the profile and sends the delete. The
 * profile's gateway is started the way the stack's layout runs one: `gateway.standalone: true`,
 * as 019-pin-profile-gateways.sh pins at boot, then its own s6 slot. What the container holds is
 * read with a Python program that looks only at this profile's paths and process.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getHermesGatewaySession, resetHermesGatewaySessionForTests } from '../hermes/hermesGatewaySession';
import { standInReady, standInSkipReason, startStandInGateway } from '../hermes/__tests__/standInGateway';
import { execInHermes, probeStack, pythonJsonInHermes, skipNote, type StackTarget } from './stackHarness';

const onRunningStack = process.env.BOUNDARY_STACK_WRITES === '1';
const probe = onRunningStack ? await probeStack() : null;
const ready = probe ? probe.ok : standInReady;
const note = probe ? skipNote(probe) : standInReady ? '' : ` (skipped: ${standInSkipReason})`;

const NAME = `bt-delete-${randomBytes(4).toString('hex')}`;
/** Starting the container has its own limit of 120 s. */
const START_TIMEOUT_MS = 150_000;
const GATEWAY_TIMEOUT_MS = 90_000;
/** The delete's own limit, in seconds, as Hermes takes it. */
const DELETE_TIMEOUT_S = 120;
/** Hermes rescans the profiles every 30 s. */
const RESCAN_WAIT_MS = 35_000;

interface ProfileState {
  folder: boolean;
  tombstone: boolean;
  service: boolean;
  /** The live process `gateway.pid` names, or null. */
  gatewayPid: number | null;
  /** Whether the process asked about is running. */
  pidAlive: boolean;
}

const STATE_PROGRAM = `
import json, os
from pathlib import Path
name = os.environ["BT_PROFILE"]
asked = os.environ.get("BT_PID") or ""
profiles = Path(os.environ.get("HERMES_HOME") or "/opt/data") / "profiles"

def alive(pid):
    try:
        stat = Path("/proc", str(pid), "stat").read_text()
    except OSError:
        return False
    return stat.rsplit(")", 1)[1].split()[0] != "Z"

pid = None
try:
    raw = (profiles / name / "gateway.pid").read_text().strip()
    pid = int(json.loads(raw)["pid"] if raw.startswith("{") else raw)
except (OSError, ValueError, KeyError):
    pass
print(json.dumps({
    "folder": (profiles / name).exists(),
    "tombstone": (profiles / ".deleted" / name).exists(),
    "service": Path("/run/hermes-service", "gateway-" + name).exists(),
    "gatewayPid": pid if pid and alive(pid) else None,
    "pidAlive": bool(asked) and alive(asked),
}))
`;

describe.skipIf(!ready)(`Deleting an agent's profile${note}`, () => {
  let target: Pick<StackTarget, 'docker' | 'container'>;
  let close: (() => Promise<void>) | undefined;

  const readState = (pid?: number) =>
    pythonJsonInHermes<ProfileState>(target as StackTarget, STATE_PROGRAM, {
      env: { BT_PROFILE: NAME, ...(pid ? { BT_PID: String(pid) } : {}) },
    });
  const hermes = async (...args: string[]) => {
    const { code } = await execInHermes(target as StackTarget, ['hermes', '-p', NAME, ...args]);
    if (code !== 0) throw new Error(`hermes ${args.join(' ')} exited ${code}`);
  };
  const createProfile = () =>
    getHermesGatewaySession().createProfile({ name: NAME, description: 'Boundary stack test', soul: 'Stack test.', mirrorCredentials: false });
  const deleteProfile = () => getHermesGatewaySession().deleteProfile(NAME);

  beforeAll(async () => {
    if (probe) {
      if (!probe.ok) throw new Error('no stack');
      target = probe.target;
    } else {
      const standIn = await startStandInGateway();
      close = standIn.close;
      target = { docker: 'docker', container: standIn.container };
    }
    resetHermesGatewaySessionForTests();
  }, START_TIMEOUT_MS);

  afterAll(async () => {
    try {
      // A throwaway container takes the profile with it.
      if (probe?.ok && (await readState()).folder) await deleteProfile();
    } finally {
      resetHermesGatewaySessionForTests();
      await close?.();
    }
  }, (DELETE_TIMEOUT_S + 30) * 1000);

  it(
    'cli.exec deletes a profile whose gateway is running',
    async () => {
      await createProfile();
      await hermes('config', 'set', 'gateway.standalone', 'true');
      await hermes('gateway', 'start');
      let pid: number | null = null;
      const deadline = Date.now() + GATEWAY_TIMEOUT_MS;
      while (!pid) {
        if (Date.now() > deadline) throw new Error(`the profile's gateway didn't start within ${GATEWAY_TIMEOUT_MS} ms`);
        await new Promise((r) => setTimeout(r, 500));
        pid = (await readState()).gatewayPid;
      }
      expect(await readState(pid)).toEqual({ folder: true, tombstone: false, service: true, gatewayPid: pid, pidAlive: true });

      const started = Date.now();
      expect(await deleteProfile()).toEqual({ code: 0 });
      process.stdout.write(`[test:stack] profile delete took ${((Date.now() - started) / 1000).toFixed(1)} s\n`);

      const gone: ProfileState = { folder: false, tombstone: true, service: false, gatewayPid: null, pidAlive: false };
      expect(await readState(pid)).toEqual(gone);
      await new Promise((r) => setTimeout(r, RESCAN_WAIT_MS));
      expect(await readState(pid)).toEqual(gone);

      // The name can be used again.
      await createProfile();
      expect(await readState()).toMatchObject({ folder: true, tombstone: false });
      expect(await deleteProfile()).toEqual({ code: 0 });
      expect((await readState()).folder).toBe(false);
    },
    GATEWAY_TIMEOUT_MS + RESCAN_WAIT_MS + 2 * DELETE_TIMEOUT_S * 1000 + 60_000
  );
});
