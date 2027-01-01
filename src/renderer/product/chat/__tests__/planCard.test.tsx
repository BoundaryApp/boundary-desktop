import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge, FakeHermesChat } from '../../../__tests__/fakeBridge';
import type { HermesChatMessage } from '../../../../shared/types/hermesChat';
import type { ResolvedSessionInference } from '../../../../shared/types/inference';
import {
  changedStep,
  newStoredPlan,
  PROPOSE_PLAN_HERMES_NAME,
  type PlanStep,
  type PlanView,
} from '../../../../shared/stepPlans';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';

const ipcCalls = await vi.hoisted(() => import('./ipcCalls'));
ipcCalls.settleBeforeWaits();

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { STOP_GUARD_MS, WorkbenchThread } from '../WorkbenchThread';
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
const STACK: ResolvedSessionInference = {
  slot: 'local',
  modelId: 'qwen-local',
  configured: true,
  fallbacks: [{ slot: 'openrouter', modelId: 'deepseek-flash' }],
} as ResolvedSessionInference;

let bridge: FakeBridge;
let chat: FakeHermesChat;
/** What main holds: it outlives the renderer, as the store's file does. */
let on: boolean;
let saved: Map<string, PlanView>;
let failSaves: boolean;

beforeEach(() => {
  on = true;
  saved = new Map();
  failSaves = false;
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
    // A chat whose stack starts with Local has its health checked.
    onboarding: { probeSlotHealth: async () => ({ health: 'ok' }) as never },
    stepPlans: {
      isOn: async () => on,
      onChanged: b.listen('step-plans:on-changed'),
      onRunChanged: b.listen('step-plans:run-changed'),
      open: async ({ callId, proposal }) => {
        const view = saved.get(callId) ?? { state: 'ok', plan: newStoredPlan(proposal) };
        saved.set(callId, view);
        return { success: true, view };
      },
      changeStep: async ({ callId, stepId, change }) => {
        const held = saved.get(callId);
        if (failSaves || held?.state !== 'ok') return { success: false, error: 'disk full' };
        const nodes = held.plan.nodes.map((s) => (s.id === stepId ? changedStep(s, change)! : s));
        const view: PlanView = { state: 'ok', plan: { ...held.plan, nodes } };
        saved.set(callId, view);
        return { success: true, view };
      },
    },
  })));
});

afterEach(async () => {
  await ipcCalls.settle();
  cleanup();
  vi.restoreAllMocks();
  expect(bridge.unfaked).toEqual([]);
});

async function open() {
  render(
    <HostedChatRuntime sessionId="s1">
      <WorkbenchThread {...threadProps({ sessionId: 's1' })} />
    </HostedChatRuntime>
  );
  await ipcCalls.settle();
}

/** The chat opened again by a new renderer: only main's state is left. */
async function reopen() {
  cleanup();
  resetIpcStoresForTests();
  await open();
}

const turn = (callId: string, title = PROPOSAL.title): HermesChatMessage[] => [
  { role: 'user', content: 'Plan it', rowId: 1 },
  { role: 'assistant', content: 'Ready.', plansProposed: [{ callId, proposal: { ...PROPOSAL, title } }] },
];
const card = (title = PROPOSAL.title) => screen.queryByRole('region', { name: title });
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = async (el: HTMLElement) => {
  await act(async () => fireEvent.click(el));
  await ipcCalls.settle();
};
const stepsOf = (callId = 'c1'): PlanStep[] => {
  const view = saved.get(callId);
  return view?.state === 'ok' ? view.plan.nodes : [];
};
const store = (callId: string, change: (steps: PlanStep[]) => PlanStep[]) => {
  const plan = newStoredPlan(PROPOSAL);
  saved.set(callId, { state: 'ok', plan: { ...plan, nodes: change(plan.nodes) } });
};

describe('plan card', () => {
  it('shows a card for a live propose_plan call (2.1)', async () => {
    await open();
    const input = screen.getByPlaceholderText('Message Hermes…') as HTMLTextAreaElement;
    await act(async () => setValue(input, 'Plan the newsletter'));
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await ipcCalls.settle();
    for (const status of ['running', 'done'] as const) {
      await chat.tool({ toolId: 'c1', name: PROPOSE_PLAN_HERMES_NAME, status, args: PROPOSAL });
    }
    await chat.stream('The plan is ready.');
    await chat.finish();
    await ipcCalls.settle();
    const region = within(card()!);
    expect(region.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      expect.stringContaining('Read notes'),
      expect.stringContaining('Draft it'),
      expect.stringContaining('Send it'),
    ]);
    expect(region.getByText('3 steps')).toBeTruthy();
    expect(region.getByText('Not started')).toBeTruthy();
  });

  it('makes no card from a plan written in the reply (2.1)', async () => {
    chat.history = [
      { role: 'user', content: 'Plan it', rowId: 1 },
      { role: 'assistant', content: '1. Read notes\n2. Draft it\n3. Send it' },
    ];
    await open();
    expect(screen.queryByRole('region', { name: /newsletter/i })).toBeNull();
    expect(saved.size).toBe(0);
  });

  it('keeps rules through a new renderer (2.2)', async () => {
    chat.history = turn('c1');
    await open();
    await click(button('Step 2 · On start'));
    await click(screen.getByRole('radio', { name: /Check with me/ }));
    expect(stepsOf()[1].rules).toEqual([{ point: 'before_start', kind: 'check_with_me' }]);
    await reopen();
    expect(button('Step 2 · On start: Check with me')).toBeTruthy();
    expect(screen.getByText('3 steps · 1 with rules')).toBeTruthy();
  });

  it('follows the flag, and keeps the rules while it is off (2.3)', async () => {
    chat.history = turn('c1');
    store('c1', ([a, ...rest]) => [{ ...a, rules: [{ point: 'before_start', kind: 'tell_me' }] }, ...rest]);
    on = false;
    await open();
    expect(card()).toBeNull();
    await bridge.emit('step-plans:on-changed', true);
    await ipcCalls.settle();
    expect(button('Step 1 · On start: Tell me')).toBeTruthy();
    await bridge.emit('step-plans:on-changed', false);
    await ipcCalls.settle();
    expect(card()).toBeNull();
  });

  it('shows a plan from a newer version with nothing to change (2.4)', async () => {
    chat.history = turn('c1');
    saved.set('c1', { state: 'newer' });
    await open();
    const region = within(card()!);
    expect(region.getByText(/^Made by a newer version of .+\.$/)).toBeTruthy();
    expect(region.getByText('Draft it')).toBeTruthy();
    expect(region.queryAllByRole('button')).toEqual([]);
  });

  it('makes an earlier plan read-only and shows what was set on it', async () => {
    chat.history = [...turn('c1', 'First plan'), ...turn('c2', 'Second plan')];
    const later = { point: 'before_start', kind: 'wait_until' };
    const criteria = { point: 'after_finish', kind: 'success_criteria', settings: { text: 'It was sent', retries: 2 } };
    store('c1', ([a, b, c]) => [{ ...a, rules: [later] }, { ...b, note: 'Be brief' }, { ...c, rules: [criteria] }]);
    await open();
    const first = within(card(PROPOSAL.title)!);
    expect(first.getByText('Replaced by a newer plan')).toBeTruthy();
    expect(first.queryAllByRole('button')).toEqual([]);
    expect(first.getByText('Rule from another version')).toBeTruthy();
    expect(first.getByText('Note: Be brief')).toBeTruthy();
    expect(first.getByText('Success criteria: It was sent')).toBeTruthy();
    expect(within(card('Second plan')!).getByText('Not started')).toBeTruthy();
  });

  it('shows the card under the user’s message when no reply came', async () => {
    const [user, reply] = turn('c1');
    chat.history = [{ ...user, plansProposed: reply.plansProposed }];
    await open();
    expect(button('Step 1 · On start')).toBeTruthy();
  });

  it('skips a step in place', async () => {
    chat.history = turn('c1');
    await open();
    await click(button('Step 2 · Settings'));
    await click(button('Skip this step'));
    const row = screen.getAllByRole('listitem').find((li) => li.textContent?.includes('Draft it'))!;
    expect(row.textContent).toContain('Skipped');
    expect(row.textContent).toMatch(/^2/);
    expect(stepsOf()[1].skip).toBe(true);
  });

  it('saves a note when the menu closes, and a model from the chat’s stack', async () => {
    chat.history = turn('c1');
    await open();
    await click(button('Step 1 · Settings'));
    const note = screen.getByLabelText('Note for the agent') as HTMLTextAreaElement;
    await act(async () => fireEvent.change(note, { target: { value: 'Skip the 2025 folder' } }));
    await click(button('Done'));
    expect(stepsOf()[0].note).toBe('Skip the 2025 folder');
    await click(button('Step 1 · Settings: Note'));
    const model = screen.getByLabelText('Model for this step') as HTMLSelectElement;
    expect(model.options).toHaveLength(3);
    await act(async () => fireEvent.change(model, { target: { value: model.options[2].value } }));
    await ipcCalls.settle();
    expect(stepsOf()[0].model).toEqual({ slot: 'openrouter', modelId: 'deepseek-flash' });
  });

  it('saves success criteria once they have text', async () => {
    chat.history = turn('c1');
    await open();
    await click(button('Step 3 · On finish'));
    await click(screen.getByRole('radio', { name: /Success criteria/ }));
    await click(button('Done'));
    expect(stepsOf()[2].rules).toEqual([]);
    await click(button('Step 3 · On finish'));
    await click(screen.getByRole('radio', { name: /Success criteria/ }));
    const text = screen.getByRole('textbox', { name: 'Success criteria' });
    await act(async () => fireEvent.change(text, { target: { value: 'The test email arrived' } }));
    await act(async () => fireEvent.change(screen.getByLabelText('If not met, retry'), { target: { value: '4' } }));
    await click(button('Done'));
    expect(stepsOf()[2].rules).toEqual([
      { point: 'after_finish', kind: 'success_criteria', settings: { text: 'The test email arrived', retries: 4 } },
    ]);
  });

  it('lets a later choice replace criteria that end in a space', async () => {
    chat.history = turn('c1');
    await open();
    await click(button('Step 3 · On finish'));
    await click(screen.getByRole('radio', { name: /Success criteria/ }));
    const text = screen.getByRole('textbox', { name: 'Success criteria' });
    await act(async () => fireEvent.change(text, { target: { value: 'It was sent ' } }));
    await act(async () => fireEvent.blur(text));
    expect(stepsOf()[2].rules).toHaveLength(1);
    await click(screen.getByRole('radio', { name: /Move on/ }));
    await click(button('Done'));
    expect(stepsOf()[2].rules).toEqual([]);
  });

  it('keeps the card of a turn stopped after it proposed a plan', async () => {
    await open();
    const input = screen.getByPlaceholderText('Message Hermes…') as HTMLTextAreaElement;
    await act(async () => setValue(input, 'Plan the newsletter'));
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await ipcCalls.settle();
    await chat.tool({ toolId: 'c1', name: PROPOSE_PLAN_HERMES_NAME, status: 'done', args: PROPOSAL });
    await ipcCalls.settle();
    expect(card()).toBeTruthy();
    // Past the guard that ignores a Stop pressed straight after sending.
    const now = Date.now() + STOP_GUARD_MS + 50;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await click(button('Stop response'));
    expect(chat.cancelChat).toHaveBeenCalled();
    expect(card()).toBeTruthy();
  });

  it('puts the old rule back and says so when a change can’t be saved', async () => {
    chat.history = turn('c1');
    await open();
    failSaves = true;
    await click(button('Step 1 · On start'));
    await click(screen.getByRole('radio', { name: /Tell me/ }));
    await click(button('Done'));
    expect(within(card()!).getByRole('alert').textContent).toBe('That change couldn’t be saved.');
    expect(button('Step 1 · On start')).toBeTruthy();
  });

  it('returns focus to the step’s button when Escape closes its menu', async () => {
    chat.history = turn('c1');
    await open();
    const trigger = button('Step 1 · On start');
    trigger.focus();
    await click(trigger);
    expect(screen.getByRole('dialog', { name: 'Step 1 · On start' }).contains(document.activeElement)).toBe(true);
    await act(async () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
    await ipcCalls.settle();
    expect(screen.queryByRole('dialog', { name: 'Step 1 · On start' })).toBeNull();
    // Radix moves focus back in a timer after the menu unmounts.
    await waitFor(() => expect(document.activeElement).toBe(button('Step 1 · On start')));
  });
});
