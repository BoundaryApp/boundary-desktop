/** The step list the Current tab shows for a run, grouped into the parts a person is needed for. */
import { stepKind, type StepReport, type TestPackage } from '../core';

/** The host's own wording for an action, as an approval card and the step list show it. */
export type DescribeAction = (action: string, args: Record<string, unknown>) => string;

export interface OutlineStep {
  id: string;
  role: string;
  kind: StepReport['kind'];
  text: string;
  /** Index into the outline's `parts`. */
  part: number;
}

/** The name of part 0: the steps before the first ready step. */
const FIRST_PART = 'Before you’re needed';

const MINUTES_PER_STEP = 15 / 60;

/** The rough length of a run, in whole minutes, shown on the start card and the Run tab. */
export function runMinutes(pkg: TestPackage): number {
  return Math.max(1, Math.ceil(pkg.steps.length * MINUTES_PER_STEP));
}

/**
 * Every step of the package with its text and part. Each ready step starts a new part, named by
 * its `title` or `Part N`, where N counts ready steps from 1.
 */
export function outlineOf(pkg: TestPackage, describeAction: DescribeAction): { steps: OutlineStep[]; parts: string[] } {
  const parts = [FIRST_PART];
  const steps = pkg.steps.map((step): OutlineStep => {
    const kind = stepKind(step);
    let text: string;
    if ('action' in step) text = describeAction(step.action, step.args ?? {});
    else if ('expect' in step) text = `Check ${'state' in step.expect ? step.expect.state : step.expect.event}`;
    else if ('human' in step) text = step.human.ask;
    else if ('ready' in step) {
      parts.push(step.ready.title ?? `Part ${parts.length}`);
      text = `Get ready: ${step.ready.title ?? step.ready.where}`;
    } else text = 'Agent check';
    return { id: step.id, role: step.role, kind, text, part: parts.length - 1 };
  });
  return { steps, parts };
}
