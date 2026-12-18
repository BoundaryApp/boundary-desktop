import { approvalAction, stepApprovers, stepKind, type ActionStep, type LogProbe, type TestPackage } from '../core';
import { MAX_PROBES_PER_CALL } from '../protocol';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Steps that will put a card in front of `role`: its human and ready steps, and any step whose approvers include it. */
export function countAsks(pkg: TestPackage, role: string): number {
  return pkg.steps.filter((s) => {
    const kind = stepKind(s);
    return (s.role === role && (kind === 'human' || kind === 'ready')) || stepApprovers(pkg, s).includes(role);
  }).length;
}

/** How many ready steps the role has: the times the run needs the tester at the screen. */
export function countReady(pkg: TestPackage, role: string): number {
  return pkg.steps.filter((s) => s.role === role && stepKind(s) === 'ready').length;
}

/**
 * What one allowed run may do on this machine: the bound role's actions plus the host's `always`
 * actions (its status check, and its clear-leftovers action, which the conductor's Clear button
 * sends and which touches only state named for a run), the package's probes, the approval cards
 * the role is asked, and one-use grants for the role's own actions that every one of its steps gates.
 */
export class TesterGate {
  readonly actions: Set<string>;
  /** Actions of steps, any role's, whose approvers include the bound role. */
  readonly approvable = new Set<string>();
  private readonly gated = new Set<string>();
  private readonly grants = new Set<string>();
  private readonly logsAction: string;

  constructor(
    private readonly pkg: TestPackage,
    role: string,
    o: { always: readonly string[]; logsAction: string },
  ) {
    this.actions = new Set(o.always);
    this.logsAction = o.logsAction;
    const asked = (s: TestPackage['steps'][number]): boolean => stepApprovers(pkg, s).includes(role);
    for (const step of pkg.steps) if (asked(step)) this.approvable.add(approvalAction(step));
    const steps = pkg.steps.filter((s): s is ActionStep => s.role === role && stepKind(s) === 'action');
    for (const step of steps) this.actions.add(step.action);
    for (const action of this.actions) {
      const using = steps.filter((s) => s.action === action);
      if (using.length > 0 && using.every(asked)) this.gated.add(action);
    }
  }

  /** Records an approval card's answer; only `allowed` on the role's own gated action grants one later call. */
  approved(action: string, answer: string | null): void {
    if (answer === 'allowed' && this.gated.has(action)) this.grants.add(action);
  }

  /** Whether a call to `action` may run now; uses up the action's grant when it needs one. */
  takeGrant(action: string): boolean {
    if (!this.gated.has(action)) return true;
    return this.grants.delete(action);
  }

  /** Why a log-collecting call's probes aren't allowed, or null. Each must equal a declared probe. */
  probeRefusal(args: Record<string, unknown>): string | null {
    const probes = args.probes;
    if (!Array.isArray(probes) || probes.length === 0) return `${this.logsAction}: probes is missing`;
    if (probes.length > MAX_PROBES_PER_CALL) return `At most ${MAX_PROBES_PER_CALL} probes per call.`;
    const declared: LogProbe[] = this.pkg.logs;
    const matches = (p: unknown): boolean =>
      isRecord(p) &&
      Object.keys(p).length === 4 &&
      declared.some((d) => d.id === p.id && d.file === p.file && d.pattern === p.pattern && d.maxLines === p.maxLines);
    return probes.every(matches) ? null : 'A probe isn’t in this package.';
  }
}
