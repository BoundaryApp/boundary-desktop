import { approvalAction, stepApprovers, type CardAsk, type TestPackage } from '../core';
import type { CardInput } from './cards';
import type { DescribeAction } from './outline';

/**
 * The steps that will ask `roles` to allow them, in package order, for the start card: each by its
 * `why`, or the host's wording for its action when it has none.
 */
export function describeApprovals(pkg: TestPackage, roles: readonly string[], describeAction: DescribeAction): string[] {
  return pkg.steps
    .filter((s) => stepApprovers(pkg, s).some((name) => roles.includes(name)))
    .map((s) => s.why ?? describeAction(approvalAction(s), 'action' in s ? (s.args ?? {}) : {}));
}

/** The card shown for a question, a ready step or an approval request; approvals in the host's wording. */
export function cardInput(card: CardAsk, developer: string, describeAction: DescribeAction): CardInput {
  if (card.kind === 'question') {
    return {
      kind: 'question',
      developer,
      step: card.step,
      ask: card.ask,
      answers: card.answers,
      ...(card.means !== undefined ? { means: card.means } : {}),
      ...(card.after !== undefined ? { after: card.after } : {}),
      ...(card.do !== undefined ? { do: card.do } : {}),
    };
  }
  if (card.kind === 'ready') {
    return {
      kind: 'ready',
      developer,
      step: card.step,
      where: card.where,
      watch: card.watch,
      ...(card.title !== undefined ? { title: card.title } : {}),
      ...(card.do !== undefined ? { do: card.do } : {}),
      ...(card.questions !== undefined ? { questions: card.questions } : {}),
    };
  }
  return {
    kind: 'approval',
    developer,
    text: describeAction(card.action, card.args),
    ...(card.why !== undefined ? { why: card.why } : {}),
  };
}
