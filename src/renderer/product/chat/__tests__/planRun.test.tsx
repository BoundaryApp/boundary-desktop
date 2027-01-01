import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import type { HermesChatMessage } from '../../../../shared/types/hermesChat';
import type { ResolvedSessionInference } from '../../../../shared/types/inference';
import {
  newStoredPlan,
  type PlanRunState,
  type PlanStep,
  type PlanView,
  type StepPlanResult,
  type SummariseChatResult,
} from '../../../../shared/stepPlans';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';
import { resetChatOpenRequestsForTests, useChatOpenRequests } from '../chatOpenRequests';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import { setValue } from '../../../__tests__/formInput';

const PROPOSAL = {
  title: 'January newsletter',
  steps: [
    { title: 'Read notes', detail: 'Six files, read only' },
    { title: 'Draft it', detail: 'About 600 words' },
    { title: 'Send it', detail: 'Garden club list' },
  ],
};
const LINE = 'Runs while Boundary is open. Quitting or sleeping this Mac pauses it.';
const STACK = {
  slot: 'local',
  modelId: 'qwen-local',
  configured: true,
  fallbacks: [],
} as unknown as ResolvedSessionInference;

let bridge: FakeBridge;
let chat: FakeHermesChat;
let saved: Map<string, PlanView>;
let opened: string[];
const api = {
  summarise: vi.fn<() => Promise<SummariseChatResult>>(),
  run: vi.fn<(payload: { chatSummary: string }) => Promise<StepPlanResult>>(),
  answer: vi.fn<(payload: unknown) => Promise<StepPlanResult>>(),
  stop: vi.fn<(payload: unknown) => Promise<StepPlanResult>>(),
  cancelSummary: vi.fn<(payload: unknown) => Promise<void>>(),
};
/** What `open` answers, when a test holds it back. */
let openGate: Promise<void> | null;

const planView = (run?: PlanRunState, change?: (steps: PlanStep[]) => PlanStep[]): PlanView => {
  const plan = newStoredPlan(PROPOSAL);
  return { state: 'ok', plan: { ...plan, nodes: change ? change(plan.nodes) : plan.nodes, ...(run ? { run } : {}) } };
};

const runState = (over: Partial<PlanRunState> = {}): PlanRunState => ({
  id: 'abcd1234',
  status: 'running',
  sessionId: 'run-chat',
  chatSummary: '',
  steps: { s1: { state: 'running' } },
  ...over,
});

const held = (
  kind: NonNullable<PlanRunState['hold']>['kind'],
  stepId: string,
  steps: PlanRunState['steps'],
  text?: string,
  id = `${stepId}:${kind}`
): PlanRunState => runState({ status: 'held', steps, hold: { id, stepId, kind, nextAttempt: 2, ...(text ? { text } : {}) } });

beforeEach(() => {
  saved = new Map();
  opened = [];
  openGate = null;
  api.summarise.mockReset().mockResolvedValue({ success: true, summary: 'We talked about January.' });
  api.run.mockReset().mockImplementation(async () => ({ success: true, view: planView(runState()) }));
  api.answer.mockReset().mockImplementation(async () => ({ success: true }));
  api.cancelSummary.mockReset().mockResolvedValue(undefined);
  api.stop.mockReset().mockImplementation(async () => ({
    success: true,
    view: planView(runState({ status: 'stopped', steps: { s1: { state: 'failed' } } })),
  }));
  ({ bridge, chat } = installChatBridge('s1', (_chat, b) => ({
    hermesChat: {
      getSessionInference: async () => ({
        success: true,
        override: null,
        resolved: STACK,
        marks: [],
        poolTurns: [],
        turnWindows: [],
      }),
    },
    onboarding: { probeSlotHealth: async () => ({ health: 'ok' }) as never },
    stepPlans: {
      isOn: async () => true,
      onChanged: b.listen('step-plans:on-changed'),
      onRunChanged: b.listen('step-plans:run-changed'),
      open: ({ callId, proposal }) => {
        const view: PlanView = saved.get(callId) ?? { state: 'ok', plan: newStoredPlan(proposal) };
        const answer: StepPlanResult = { success: true, view };
        return openGate ? ipcCalls.hold(openGate.then(() => answer)) : Promise.resolve(answer);
      },
      ...api,
    },
  })));
});

afterEach(async () => {
  await ipcCalls.settle();
  cleanup();
  resetChatOpenRequestsForTests();
  vi.restoreAllMocks();
  expect(bridge.unfaked).toEqual([]);
});

const Opened: React.FC = () => {
  useChatOpenRequests((id) => opened.push(id));
  return null;
};

const turn = (callId = 'c1', title = PROPOSAL.title): HermesChatMessage[] => [
  { role: 'user', content: 'Plan it', rowId: 1 },
  { role: 'assistant', content: 'Ready.', plansProposed: [{ callId, proposal: { ...PROPOSAL, title } }] },
];

async function open(view?: PlanView) {
  if (!chat.history.length) chat.history = turn();
  if (view) saved.set('c1', view);
  render(
    <HostedChatRuntime sessionId="s1">
      <WorkbenchThread {...threadProps({ sessionId: 's1' })} />
      <Opened />
    </HostedChatRuntime>
  );
  await ipcCalls.settle();
}

const card = (title = PROPOSAL.title) => screen.getByRole('region', { name: title });
const inCard = () => within(card());
const button = (name: string | RegExp) => inCard().getByRole('button', { name });
const query = (name: string | RegExp) => inCard().queryByRole('button', { name });
const row = (title: string) => inCard().getAllByRole('listitem').find((li) => li.textContent?.includes(title))!;
const click = async (el: HTMLElement) => {
  await act(async () => fireEvent.click(el));
  await ipcCalls.settle();
};
const type = async (el: HTMLElement, value: string) => {
  await act(async () => setValue(el as HTMLTextAreaElement, value));
};
const changed = async (view: PlanView, sessionIds = ['s1'], callId = 'c1') => {
  await bridge.emit('step-plans:run-changed', { sessionIds, callId, view });
  await ipcCalls.settle();
};
const summaryField = () => inCard().getByRole('textbox', { name: 'Summary of this chat' }) as HTMLTextAreaElement;

describe('starting a plan', () => {
  it('shows the summary and runs on Start with what is in the field', async () => {
    await open();
    expect(inCard().queryByText(LINE)).toBeNull();
    await click(button('Run plan'));
    expect(summaryField().value).toBe('We talked about January.');
    expect(document.activeElement).toBe(summaryField());
    expect(inCard().getByText(LINE)).toBeTruthy();
    await type(summaryField(), 'Just the notes.');
    await click(button('Start'));
    expect(api.run).toHaveBeenCalledWith({ sessionId: 's1', callId: 'c1', chatSummary: 'Just the notes.' });
    expect(inCard().queryByRole('textbox')).toBeNull();
    expect(inCard().getByText('Running')).toBeTruthy();
    expect(inCard().getByText(LINE)).toBeTruthy();
    expect(query('Run plan')).toBeNull();
  });

  it('runs nothing on Cancel', async () => {
    await open();
    await click(button('Run plan'));
    await click(button('Cancel'));
    expect(api.run).not.toHaveBeenCalled();
    expect(inCard().queryByRole('textbox')).toBeNull();
    expect(document.activeElement).toBe(button('Run plan'));
  });

  it('starts while the summary is still being written, and keeps what was typed', async () => {
    let answer!: (r: SummariseChatResult) => void;
    api.summarise.mockImplementation(() => ipcCalls.hold(new Promise((resolve) => (answer = resolve))));
    api.run.mockImplementation(async () => ({ success: false, error: 'The plan couldn’t be started. Try again.' }));
    await open();
    await click(button('Run plan'));
    await type(summaryField(), 'Typed first.');
    await click(button('Start'));
    expect(api.run).toHaveBeenCalledWith({ sessionId: 's1', callId: 'c1', chatSummary: 'Typed first.' });
    await act(async () => answer({ success: false, error: 'The summary was cancelled.' }));
    await ipcCalls.settle();
    expect(summaryField().value).toBe('Typed first.');
    expect(inCard().queryByText('The summary was cancelled.')).toBeNull();
    expect(inCard().getByRole('alert').textContent).toBe('The plan couldn’t be started. Try again.');
  });

  it('keeps the edited summary and says why when the run is taken back', async () => {
    let answer!: (r: StepPlanResult) => void;
    api.run.mockImplementation(() => ipcCalls.hold(new Promise((resolve) => (answer = resolve))));
    await open();
    await click(button('Run plan'));
    await type(summaryField(), 'Only the notes.');
    await click(button('Start'));
    // What main sends as it stores the run, then drops it.
    await changed(planView(runState({ sessionId: null, steps: {} })));
    expect(summaryField().value).toBe('Only the notes.');
    await changed(planView());
    await act(async () => answer({ success: false, error: 'The plan couldn’t be started. Try again.' }));
    await ipcCalls.settle();
    expect(summaryField().value).toBe('Only the notes.');
    expect(inCard().getByRole('alert').textContent).toBe('The plan couldn’t be started. Try again.');
    expect(api.summarise).toHaveBeenCalledTimes(1);
  });

  it('cancels a summary still being written on Cancel, and only then', async () => {
    await open();
    await click(button('Run plan'));
    await click(button('Cancel'));
    expect(api.cancelSummary).not.toHaveBeenCalled();
    api.summarise.mockImplementation(() => ipcCalls.hold(new Promise(() => undefined)));
    await click(button('Run plan'));
    expect(inCard().getByText('Starting now runs the plan without a summary of this chat.')).toBeTruthy();
    await click(button('Cancel'));
    expect(api.cancelSummary).toHaveBeenCalledWith({ sessionId: 's1', callId: 'c1' });
  });

  it('says so when another window cancelled the summary', async () => {
    api.summarise.mockResolvedValue({ success: false, error: 'The summary was cancelled.' });
    await open();
    await click(button('Run plan'));
    expect(inCard().getByText(/The summary was cancelled\./)).toBeTruthy();
  });

  it('can still start when the summary fails, and says why', async () => {
    api.summarise.mockResolvedValue({ success: false, error: 'No model answered.' });
    await open();
    await click(button('Run plan'));
    expect(summaryField().value).toBe('');
    expect(inCard().getByText(/No model answered\./)).toBeTruthy();
    await click(button('Start'));
    expect(api.run).toHaveBeenCalledWith({ sessionId: 's1', callId: 'c1', chatSummary: '' });
  });

  it('says a step’s model choice isn’t used yet', async () => {
    await open(planView(undefined, ([a, ...rest]) => [{ ...a, model: { slot: 'local', modelId: 'qwen-local' } }, ...rest]));
    expect(within(row('Read notes')).getByText('The model choice isn’t used yet.')).toBeTruthy();
  });
});

describe('holds', () => {
  const answered = (choice: string, note?: string, holdId?: string) => ({
    runId: 'abcd1234',
    holdId: holdId ?? expect.any(String),
    answer: note ? { choice, note } : { choice },
  });

  it('offers Go ahead, Skip and Stop before a step, inside it, and sends the note with Go ahead', async () => {
    await open(planView(held('before_step', 's2', { s1: { state: 'done', summary: 'Read six.' } })));
    const step = within(row('Draft it'));
    expect(step.getByText('Check with you before this step')).toBeTruthy();
    expect(step.getByRole('button', { name: 'Skip this step' })).toBeTruthy();
    expect(step.getByRole('button', { name: 'Stop plan' })).toBeTruthy();
    expect(inCard().getAllByRole('button', { name: 'Stop plan' })).toHaveLength(1);
    await type(step.getByRole('textbox', { name: 'Note for the agent (optional)' }), ' Keep it short ');
    await click(step.getByRole('button', { name: 'Go ahead' }));
    expect(api.answer).toHaveBeenCalledWith(answered('go', 'Keep it short', 's2:before_step'));
  });

  it('leaves the note off a skip', async () => {
    await open(planView(held('before_step', 's2', {})));
    await type(inCard().getByRole('textbox', { name: 'Note for the agent (optional)' }), 'Not this');
    await click(button('Skip this step'));
    expect(api.answer).toHaveBeenCalledWith(answered('skip'));
  });

  it('offers Continue after a step, with no note', async () => {
    await open(planView(held('after_step', 's1', { s1: { state: 'done', summary: 'Read six.' } }, 'Read six.')));
    const step = within(row('Read notes'));
    expect(step.getByText('Read six.')).toBeTruthy();
    expect(step.queryByRole('textbox')).toBeNull();
    expect(query('Skip this step')).toBeNull();
    await click(button('Continue'));
    expect(api.answer).toHaveBeenCalledWith(answered('go'));
  });

  it('shows the criteria and that they can’t be checked', async () => {
    const criteria = { point: 'after_finish', kind: 'success_criteria', settings: { text: 'It was sent', retries: 2 } };
    await open(
      planView(held('criteria', 's1', { s1: { state: 'done', unreported: true, summary: 'Sent.' } }, 'Sent.'), ([a, ...r]) => [
        { ...a, rules: [criteria] },
        ...r,
      ])
    );
    const step = within(row('Read notes'));
    expect(step.getByText('Success criteria: It was sent')).toBeTruthy();
    expect(step.getByText('Boundary can’t check this yet.')).toBeTruthy();
    expect(step.getByText('Finished without a report.')).toBeTruthy();
    expect(step.getAllByText('Sent.')).toHaveLength(1);
    expect(step.getByRole('button', { name: 'Continue' })).toBeTruthy();
    await click(button('Try again'));
    expect(api.answer).toHaveBeenCalledWith(answered('retry'));
  });

  it('shows a blocked step’s question with a reply box, and sends only a written reply', async () => {
    await open(planView(held('blocked', 's1', { s1: { state: 'running', question: 'Which list?' } }, 'Which list?')));
    const step = within(row('Read notes'));
    expect(step.getByText('Which list?')).toBeTruthy();
    expect(step.getByText('Needs you')).toBeTruthy();
    expect(step.queryByText('Working')).toBeNull();
    expect((button('Reply') as HTMLButtonElement).disabled).toBe(true);
    await type(step.getByRole('textbox', { name: 'Your reply' }), 'The garden one');
    await click(button('Reply'));
    expect(api.answer).toHaveBeenCalledWith(answered('reply', 'The garden one'));
  });

  it.each([
    ['failed', 'This step failed', 'No model was reachable.'],
    ['interrupted', 'This step was interrupted', undefined],
  ] as const)('offers Try again, Skip and Stop on a %s step', async (kind, heading, text) => {
    await open(planView(held(kind, 's1', { s1: { state: 'failed', ...(text ? { error: text } : {}) } }, text)));
    const step = within(row('Read notes'));
    expect(step.getByText(heading)).toBeTruthy();
    if (text) expect(step.getByText(text)).toBeTruthy();
    for (const name of ['Try again', 'Skip this step', 'Stop plan']) expect(step.getByRole('button', { name })).toBeTruthy();
  });

  it('says a rule can’t be applied, and offers Go ahead', async () => {
    await open(planView(held('unknown_rule', 's1', {})));
    const step = within(row('Read notes'));
    expect(step.getByText('This step has a rule this version of Boundary can\'t apply.')).toBeTruthy();
    expect(step.getByRole('button', { name: 'Go ahead' })).toBeTruthy();
  });

  it('asks before stopping from a hold', async () => {
    await open(planView(held('before_step', 's1', {})));
    await click(button('Stop plan'));
    expect(api.answer).not.toHaveBeenCalled();
    const confirm = () => within(inCard().getByRole('alertdialog'));
    expect(document.activeElement).toBe(confirm().getByRole('button', { name: 'Keep it running' }));
    await click(confirm().getByRole('button', { name: 'Keep it running' }));
    expect(document.activeElement).toBe(button('Stop plan'));
    await click(button('Stop plan'));
    await click(confirm().getByRole('button', { name: 'Stop plan' }));
    expect(api.answer).toHaveBeenCalledWith(answered('stop'));
  });

  it('hides the buttons at once, and brings them back with an error', async () => {
    let answer!: (r: StepPlanResult) => void;
    api.answer.mockImplementation(() => ipcCalls.hold(new Promise((resolve) => (answer = resolve))));
    await open(planView(held('before_step', 's1', {})));
    await type(inCard().getByRole('textbox'), 'Carefully');
    await click(button('Go ahead'));
    expect(query('Go ahead')).toBeNull();
    expect(query('Skip this step')).toBeNull();
    expect(inCard().queryByRole('textbox')).toBeNull();
    await act(async () => answer({ success: false, error: 'The plan is no longer waiting for that answer.' }));
    await ipcCalls.settle();
    expect(inCard().getByRole('alert').textContent).toBe('The plan is no longer waiting for that answer.');
    expect(button('Go ahead')).toBeTruthy();
    expect((inCard().getByRole('textbox') as HTMLTextAreaElement).value).toBe('Carefully');
  });

  it('shows no buttons for a hold that is already answered, and keeps Stop plan', async () => {
    const run = held('before_step', 's1', {});
    await open(planView({ ...run, answer: { holdId: run.hold!.id, choice: 'go' } }));
    expect(query('Go ahead')).toBeNull();
    expect(button('Stop plan')).toBeTruthy();
  });

  it('announces a hold, and moves focus to it only when focus was in the card', async () => {
    await open(planView(runState()));
    const status = () => inCard().getByRole('status');
    expect(status().textContent).toBe('');
    const composer = screen.getByPlaceholderText('Message Hermes…');
    composer.focus();
    await changed(planView(held('before_step', 's2', { s1: { state: 'done' } })));
    expect(status().textContent).toBe('Step 2 needs you: Check with you before this step');
    expect(document.activeElement).toBe(composer);
    button('Go ahead').focus();
    await click(button('Go ahead'));
    expect(card().contains(document.activeElement)).toBe(true);
    await changed(planView(held('after_step', 's2', { s1: { state: 'done' }, s2: { state: 'done' } })));
    const hold = inCard().getByRole('group', { name: 'Check the result before the run goes on' });
    expect(document.activeElement).toBe(hold);
  });
});

describe('a run on the card', () => {
  it('shows each step’s state and what finished steps reported', async () => {
    await open(
      planView(
        runState({
          steps: {
            s1: { state: 'done', summary: '**Read** six.', unreported: true },
            s2: { state: 'running' },
          },
        })
      )
    );
    expect(within(row('Read notes')).getByText('Done')).toBeTruthy();
    expect(within(row('Read notes')).getByText('**Read** six.')).toBeTruthy();
    expect(within(row('Read notes')).getByText('Finished without a report.')).toBeTruthy();
    expect(within(row('Draft it')).getByText('Working')).toBeTruthy();
    expect(within(row('Send it')).getByText('Waiting')).toBeTruthy();
    // Only a step that hasn't started keeps its rule controls.
    expect(within(row('Read notes')).queryAllByRole('button')).toEqual([]);
    expect(within(row('Draft it')).queryAllByRole('button')).toEqual([]);
    expect(within(row('Send it')).getByRole('button', { name: 'Step 3 · On start' })).toBeTruthy();
    await changed(
      planView(runState({ status: 'done', steps: { s1: { state: 'skipped' }, s2: { state: 'failed', error: 'It broke.' } } }))
    );
    expect(within(row('Read notes')).getByText('Skipped')).toBeTruthy();
    expect(within(row('Draft it')).getByText('Failed')).toBeTruthy();
    expect(within(row('Draft it')).getByText('It broke.')).toBeTruthy();
    expect(inCard().queryByText(LINE)).toBeNull();
    expect(query('Stop plan')).toBeNull();
    expect(query(/^Step /)).toBeNull();
  });

  it.each([
    ['model', 'Waiting for the model'],
    ['approval', 'Waiting for your approval'],
    ['stack', 'Waiting for the agent stack'],
  ] as const)('says it is waiting for the %s', async (waitingFor, text) => {
    await open(planView(runState({ waitingFor })));
    expect(inCard().getByText(text, { ignore: '[role="status"]' })).toBeTruthy();
    expect(button('Open chat')).toBeTruthy();
  });

  it('opens the run’s chat', async () => {
    await open(planView(runState({ waitingFor: 'approval' })));
    await click(button('Open chat'));
    expect(opened).toEqual(['run-chat']);
  });

  it('brings the main window forward first from a chat shown outside it', async () => {
    chat.history = turn();
    saved.set('c1', planView(runState()));
    const leave = vi.fn();
    render(
      <HostedChatRuntime sessionId="s1">
        <WorkbenchThread {...threadProps({ sessionId: 's1', compact: { placeholder: 'Ask', onOpenInWindow: leave } })} />
        <Opened />
      </HostedChatRuntime>
    );
    await ipcCalls.settle();
    await click(button('Open chat'));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(opened).toEqual(['run-chat']);
  });

  it('asks before Stop plan, then stops', async () => {
    await open(planView(runState()));
    await click(button('Stop plan'));
    expect(api.stop).not.toHaveBeenCalled();
    await click(within(inCard().getByRole('alertdialog')).getByRole('button', { name: 'Stop plan' }));
    expect(api.stop).toHaveBeenCalledWith({ runId: 'abcd1234' });
    expect(inCard().getByText('Stopped')).toBeTruthy();
    expect(query('Stop plan')).toBeNull();
    expect(button('Open chat')).toBeTruthy();
  });

  it('says why a run that couldn’t go on was stopped', async () => {
    const error = 'The plan couldn’t start, because its chat couldn’t be created.';
    await open(planView(runState({ status: 'stopped', sessionId: null, steps: {}, error })));
    expect(inCard().getByText(error)).toBeTruthy();
    expect(query('Open chat')).toBeNull();
    expect(within(row('Read notes')).getByText('Not run')).toBeTruthy();
  });

  it('announces a wait for approval', async () => {
    await open(planView(runState()));
    await changed(planView(runState({ waitingFor: 'approval' })));
    expect(inCard().getByRole('status').textContent).toBe('Waiting for your approval');
  });

  it('doesn’t let the answer to a stop replace a newer change', async () => {
    let answer!: (r: StepPlanResult) => void;
    api.answer.mockImplementation(() => ipcCalls.hold(new Promise((resolve) => (answer = resolve))));
    const hold = held('before_step', 's1', { s1: { state: 'waiting' } });
    await open(planView(hold));
    await click(button('Go ahead'));
    await changed(planView(runState()));
    await act(async () => answer({ success: true, view: planView({ ...hold, answer: { holdId: hold.hold!.id, choice: 'go' } }) }));
    await ipcCalls.settle();
    expect(inCard().queryByText('Answer sent.')).toBeNull();
    expect(row('Read notes').textContent).toContain('Working');
  });

  it('offers no start rule or skip once the run has read them, and shows the step as waiting', async () => {
    const steps = { s1: { state: 'waiting' as const, startRead: true as const } };
    await open(planView(runState({ steps }), (nodes) => nodes.map((n, i) => (i === 0 ? { ...n, skip: true } : n))));
    expect(row('Read notes').textContent).toContain('Waiting');
    expect(row('Read notes').textContent).not.toContain('Skipped');
    expect(within(row('Read notes')).queryByRole('button', { name: /On start/ })).toBeNull();
    expect(within(row('Read notes')).getByRole('button', { name: /On finish/ })).toBeTruthy();
    await click(within(row('Read notes')).getByRole('button', { name: /Settings/ }));
    expect(screen.queryByRole('button', { name: /skip this step/i })).toBeNull();
    expect(within(row('Draft it')).getByRole('button', { name: /On start/ })).toBeTruthy();
  });

  it('takes changes for its own chat and call only', async () => {
    await open();
    await changed(planView(runState()), ['other']);
    await changed(planView(runState()), ['s1'], 'c2');
    expect(inCard().getByText('Not started')).toBeTruthy();
    await changed(planView(runState()), ['runtime-1', 's1']);
    expect(inCard().getByText('Running')).toBeTruthy();
  });

  it('doesn’t let a late open answer replace a newer change', async () => {
    let release!: () => void;
    openGate = new Promise((resolve) => (release = resolve));
    await open();
    await changed(planView(runState()));
    expect(inCard().getByText('Running')).toBeTruthy();
    await act(async () => release());
    await ipcCalls.settle();
    expect(inCard().getByText('Running')).toBeTruthy();
  });

  it('survives a remount from history', async () => {
    await open();
    await click(button('Run plan'));
    saved.set('c1', planView(held('before_step', 's1', {})));
    cleanup();
    resetIpcStoresForTests();
    await open();
    expect(inCard().getByText('Waiting for you')).toBeTruthy();
    expect(button('Go ahead')).toBeTruthy();
    expect(card().contains(document.activeElement)).toBe(false);
  });

  it('isn’t marked replaced by a newer plan', async () => {
    chat.history = [...turn('c1', 'First plan'), ...turn('c2', 'Second plan')];
    saved.set('c1', planView(runState()));
    render(
      <HostedChatRuntime sessionId="s1">
        <WorkbenchThread {...threadProps({ sessionId: 's1' })} />
      </HostedChatRuntime>
    );
    await ipcCalls.settle();
    const cards = screen.getAllByRole('region', { name: /newsletter|plan/i });
    expect(within(cards[0]).getByText('Running')).toBeTruthy();
    expect(within(cards[0]).queryByText('Replaced by a newer plan')).toBeNull();
    expect(within(cards[0]).getByRole('button', { name: 'Stop plan' })).toBeTruthy();
  });
});
