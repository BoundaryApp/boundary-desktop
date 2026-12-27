import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostBridgeApprovalEvent } from '../../../../shared/types/hostBridge';

// Stop and host-bridge approvals across the real pieces: the running-turn registry Stop goes
// through, the approval store, and a host tool that waits on a card.

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: (): unknown[] => [] } }));
const gw = await vi.hoisted(async () =>
  (await import('../../assistant/hermes/__tests__/fakeGatewaySession')).fakeGatewaySession({})
);
vi.mock('../../assistant/hermes/hermesGatewaySession', () => ({ getHermesGatewaySession: () => gw.session }));

const { abortTurn, beginRunningTurn, endRunningTurn, resetRunningTurnsForTests } = await import(
  '../../assistant/hermes/hermesRunningTurns'
);
const approvals = await import('../approvals');
const { wireApprovalTurns } = await import('../approvalTurns');
const { executeHostTool } = await import('../hostTools');
type HostToolDeps = import('../hostTools').HostToolDeps;

let cards: HostBridgeApprovalEvent[];
let cleared: string[];
let unwire: () => void;

type TestDeps = HostToolDeps & {
  openExternal: ReturnType<typeof vi.fn>;
  writeFile: ReturnType<typeof vi.fn>;
  addGrant: ReturnType<typeof vi.fn>;
  /** Settles the open file picker with the chosen paths ([] for Cancel). */
  closePicker: (paths: string[]) => void;
  /** Settles the open Save dialog with a chosen path, or null for Cancel. */
  closeSaveDialog: (path: string | null) => void;
};

function toolDeps(): TestDeps {
  const requestApproval: HostToolDeps['requestApproval'] = (request) => approvals.requestHostBridgeApproval(request);
  let closeSaveDialog: (path: string | null) => void = () => undefined;
  let closePicker: (paths: string[]) => void = () => undefined;
  return {
    hasGrant: () => false,
    addGrant: vi.fn(),
    requestApproval,
    watchTurnStop: () => approvals.watchHostBridgeStop(),
    openExternal: vi.fn(async () => undefined),
    chooseSavePath: vi.fn(() => new Promise<string | null>((resolve) => (closeSaveDialog = resolve))),
    closeSaveDialog: (path: string | null) => closeSaveDialog(path),
    pickFiles: vi.fn(() => new Promise<string[]>((resolve) => (closePicker = resolve))),
    closePicker: (paths: string[]) => closePicker(paths),
    writeFile: vi.fn(async (): Promise<void> => undefined),
    fileSize: async (): Promise<null> => null,
    changes: { available: () => false },
    hostRun: { home: () => '/Users/me' },
    audit: vi.fn(),
    agentName: () => 'Hermes',
    now: () => Date.now(),
  } as unknown as TestDeps;
}

const openUrl = (deps: HostToolDeps) => executeHostTool('open_url', { url: 'https://example.com/' }, deps);
const pickReport = (deps: HostToolDeps) => executeHostTool('pick_files', { purpose: 'the report' }, deps);
const writeNotes = (deps: HostToolDeps) =>
  executeHostTool('write_file', { suggested_name: 'notes.md', content: 'hello' }, deps);
const textOf = (result: { content: Array<{ text: string }> }) => result.content[0].text;

beforeEach(() => {
  vi.useFakeTimers();
  cards = [];
  cleared = [];
  resetRunningTurnsForTests();
  approvals.resetHostBridgeApprovalsForTests();
  approvals.setHostBridgeApprovalSender((channel, ...args) => {
    if (channel === approvals.HOST_BRIDGE_APPROVAL_CHANNEL) cards.push(args[0] as HostBridgeApprovalEvent);
    else cleared.push((args[0] as { id: string }).id);
  });
  unwire = wireApprovalTurns();
});

afterEach(() => {
  unwire();
  approvals.resetHostBridgeApprovalsForTests();
  vi.useRealTimers();
});

describe('host-bridge approvals on Stop', () => {
  it('settles the card when its turn is stopped, and an Allow clicked afterwards runs nothing', async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    const deps = toolDeps();
    const result = openUrl(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(cards).toHaveLength(1);

    abortTurn({ requestId: 'r1' }, 'stopped');

    expect(textOf(await result)).toMatch(/stopped this turn/);
    expect(cleared).toEqual([cards[0].id]);
    expect(approvals.listPendingHostBridgeApprovals()).toEqual([]);
    expect(approvals.respondToHostBridgeApproval(cards[0].id, 'allow')).toBe(false);
    expect(deps.openExternal).not.toHaveBeenCalled();
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'denied', outcome: 'stopped' }));
  });

  it('shows no card for a call that lands after its turn was stopped', async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    abortTurn({ requestId: 'r1' }, 'stopped');
    const deps = toolDeps();

    // Stopped but still winding down, then gone within the grace window.
    expect(textOf(await openUrl(deps))).toMatch(/stopped this turn/);
    endRunningTurn('r1');
    await vi.advanceTimersByTimeAsync(approvals.STOPPED_GRACE_MS - 1);
    expect(textOf(await openUrl(deps))).toMatch(/stopped this turn/);

    expect(cards).toEqual([]);
    expect(deps.openExternal).not.toHaveBeenCalled();
  });

  it('settles a card it cannot tie to one chat when either running turn is stopped', async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    beginRunningTurn('r2', ['chat-b'], null);
    const result = openUrl(toolDeps());
    await vi.advanceTimersByTimeAsync(0);
    abortTurn({ sessionId: 'chat-b' }, 'stopped');
    expect(textOf(await result)).toMatch(/stopped this turn/);
  });

  it("leaves another chat's card alone, and asks as usual once the grace window has passed", async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    beginRunningTurn('r2', ['chat-b'], null);
    abortTurn({ requestId: 'r1' }, 'stopped');
    const deps = toolDeps();

    const fromB = openUrl(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(approvals.respondToHostBridgeApproval(cards[0].id, 'allow')).toBe(true);
    await fromB;
    expect(deps.openExternal).toHaveBeenCalledTimes(1);

    endRunningTurn('r1');
    endRunningTurn('r2');
    await vi.advanceTimersByTimeAsync(approvals.STOPPED_GRACE_MS);
    const scheduled = openUrl(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(cards).toHaveLength(2);
    expect(approvals.respondToHostBridgeApproval(cards[1].id, 'deny')).toBe(true);
    expect(textOf(await scheduled)).toMatch(/declined/);
  });
});

describe("write_file's Save dialog on Stop", () => {
  it('saves nothing when its turn is stopped while the dialog is open, even if a place is chosen', async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    const deps = toolDeps();
    const result = writeNotes(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.chooseSavePath).toHaveBeenCalledTimes(1);

    abortTurn({ requestId: 'r1' }, 'stopped');
    endRunningTurn('r1');
    deps.closeSaveDialog('/Users/me/Downloads/notes.md');

    expect(textOf(await result)).toMatch(/stopped this turn.*nothing was saved/);
    expect(deps.writeFile).not.toHaveBeenCalled();
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'denied', outcome: 'stopped' }));
  });

  it('opens no dialog for a call that lands after its turn was stopped', async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    abortTurn({ requestId: 'r1' }, 'stopped');
    const deps = toolDeps();

    expect(textOf(await writeNotes(deps))).toMatch(/stopped this turn/);
    expect(deps.chooseSavePath).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
  });

  it("saves as usual when another chat's turn is stopped", async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    beginRunningTurn('r2', ['chat-b'], null);
    abortTurn({ requestId: 'r1' }, 'stopped');
    const deps = toolDeps();
    const result = writeNotes(deps);
    await vi.advanceTimersByTimeAsync(0);
    deps.closeSaveDialog('/Users/me/Downloads/notes.md');

    expect(textOf(await result)).toBe('Saved to /Users/me/Downloads/notes.md.');
    expect(deps.writeFile).toHaveBeenCalledWith('/Users/me/Downloads/notes.md', 'hello');
  });
});

describe("pick_files' file picker on Stop", () => {
  it('shares nothing when its turn is stopped while the picker is open, even if files are chosen', async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    const deps = toolDeps();
    const result = pickReport(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.pickFiles).toHaveBeenCalledTimes(1);

    abortTurn({ requestId: 'r1' }, 'stopped');
    endRunningTurn('r1');
    deps.closePicker(['/Users/me/report.csv']);

    const message = textOf(await result);
    expect(message).toMatch(/stopped this turn.*no files were shared/);
    expect(message).not.toContain('/Users/me/report.csv');
    expect(deps.addGrant).not.toHaveBeenCalled();
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'denied', outcome: 'stopped' }));
  });

  it('opens no picker for a call that lands after its turn was stopped', async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    abortTurn({ requestId: 'r1' }, 'stopped');
    const deps = toolDeps();

    expect(textOf(await pickReport(deps))).toMatch(/stopped this turn/);
    expect(deps.pickFiles).not.toHaveBeenCalled();
  });

  it("shares the chosen files as usual when another chat's turn is stopped", async () => {
    beginRunningTurn('r1', ['chat-a'], null);
    beginRunningTurn('r2', ['chat-b'], null);
    abortTurn({ requestId: 'r1' }, 'stopped');
    const deps = toolDeps();
    const result = pickReport(deps);
    await vi.advanceTimersByTimeAsync(0);
    deps.closePicker(['/Users/me/report.csv']);

    expect(textOf(await result)).toContain('/Users/me/report.csv');
    expect(deps.addGrant).toHaveBeenCalledWith('read_file', '/Users/me/report.csv', expect.any(String));
  });
  it('a watch calls its onStop listener once when its turn is stopped, and not after it is unhooked', () => {
    beginRunningTurn('r1', ['chat-a'], null);
    const hooked = approvals.watchHostBridgeStop();
    const unhooked = approvals.watchHostBridgeStop();
    const onHooked = vi.fn();
    const onUnhooked = vi.fn();
    hooked.onStop(onHooked);
    unhooked.onStop(onUnhooked)();
    abortTurn({ requestId: 'r1' }, 'stopped');
    expect(onHooked).toHaveBeenCalledTimes(1);
    expect(onUnhooked).not.toHaveBeenCalled();
    const late = vi.fn();
    hooked.onStop(late);
    expect(late).toHaveBeenCalledTimes(1);
  });
});
