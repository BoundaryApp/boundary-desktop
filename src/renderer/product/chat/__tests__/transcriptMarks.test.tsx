import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { AssistantRuntimeProvider, useLocalRuntime } from '@assistant-ui/react';

const noop = (): void => undefined;

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));

stubElectronAPI({
  hermesChat: {
    listPendingApprovals: vi.fn(async () => []),
    listPendingCredentialRequests: vi.fn(async () => []),
    getContextBreakdown: async (): Promise<HermesChatBreakdownResult> => ({
      success: true,
      breakdown: {
        categories: [],
        contextUsed: 0,
        contextMax: 0,
        contextPercent: 0,
        contextEstimated: false,
      },
    }),
  },
  onboarding: {
    getStatus: vi.fn().mockResolvedValue({ configured: true, slots: {} }),
    probeSlotHealth: vi.fn().mockResolvedValue({ health: 'reachable' }),
  },
});

// The switch marks main notes for the chat. The chip is not mounted: the marks come from main.
const main = vi.hoisted(() => ({ marks: [] as unknown[] }));
stubElectronAPI({
  hermesChat: {
    getSessionInference: vi.fn(async () => ({ success: true, override: null, resolved: null, marks: main.marks })),
  },
});
const host = vi.hoisted(() => ({ turns: [] as unknown[] }));
stubElectronAPI({
  hostBridge: {
    listChanges: vi.fn(async () => ({ entries: [], turns: host.turns, copiedBytes: 0, capBytes: 10 * 1024 ** 3 })),
    onChanges: vi.fn(() => (): void => undefined),
  },
});
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';
import type { HermesChatBreakdownResult } from '../../../../shared/types/hermesChat';
import type { SessionProjectMark } from '../../../../shared/types/hermesProjectTypes';

const adapter = {
  async *run() {
    yield { content: [{ type: 'text' as const, text: 'ok' }] };
  },
};

const at = (hour: number, minute = 0) => new Date(Date.UTC(2026, 9, 20, hour, minute));

const messages = [
  { role: 'user' as const, content: 'first question', createdAt: at(9) },
  { role: 'assistant' as const, content: 'first answer', createdAt: at(10) },
  { role: 'user' as const, content: 'second question', createdAt: at(12) },
  { role: 'assistant' as const, content: 'second answer', createdAt: at(13) },
];

const projects = [
  { id: 'p1', name: 'Atlas', hostPath: '/Users/example/Atlas', containerPath: '/work/atlas' },
  { id: 'p2', name: 'Beacon', hostPath: '/Users/example/Beacon', containerPath: '/work/beacon' },
] as never[];

const move = (id: string, when: string, toProjectId: string): SessionProjectMark => ({
  id,
  at: when,
  kind: 'moved',
  fromProjectId: null,
  toProjectId,
});

const Harness: React.FC<{ projectMarks: SessionProjectMark[] }> = ({ projectMarks }) => {
  const runtime = useLocalRuntime(adapter, { initialMessages: messages });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <WorkbenchThread
        sessionId="s1"
        kind="hermes"
        threadTitle="Plan"
        activeProject={null}
        projects={projects}
        activeProjectId={null}
        projectMarks={projectMarks}
        toolsEnabled
        onToolsEnabledChange={noop}
        onSelectProject={noop}
        onClearProject={noop}
        onNewProject={noop}
      />
    </AssistantRuntimeProvider>
  );
};

const follows = (a: Element, b: Element) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING);

describe('transcript marks', () => {
  afterEach(() => {
    cleanup();
    main.marks = [];
  });

  it('draws each mark between the messages it happened between', async () => {
    main.marks = [
      { id: 'i1', at: at(11).toISOString(), kind: 'switched', provider: 'openrouter', modelId: 'x/model-a' },
    ];
    render(<Harness projectMarks={[move('m1', at(9, 30).toISOString(), 'p2')]} />);
    const firstQuestion = await screen.findByText('first question');
    const firstAnswer = screen.getByText('first answer');
    const secondQuestion = screen.getByText('second question');
    const moved = document.querySelector('.wb-project-mark')!;
    const switched = await screen.findByText(/^Switched to /);
    expect(follows(moved, firstQuestion)).toBe(true);
    expect(follows(firstAnswer, moved)).toBe(true);
    expect(follows(switched, firstAnswer)).toBe(true);
    expect(follows(secondQuestion, switched)).toBe(true);
  });

  it('puts a turn\u2019s Undo line after that turn\u2019s last reply, before the next question', async () => {
    host.turns = [
      {
        sessionId: 's1',
        turnKey: 'r1',
        endedAt: at(9, 30).toISOString(),
        fileCount: 2,
        undoneAt: null,
        undoneCount: null,
        running: false,
      },
    ];
    render(<Harness projectMarks={[]} />);
    const line = await screen.findByText('Changed 2 files');
    expect(follows(line, screen.getByText('first answer'))).toBe(true);
    expect(follows(screen.getByText('second question'), line)).toBe(true);
    host.turns = [];
  });

  it('puts the last turn\u2019s Undo line at the end of the transcript', async () => {
    host.turns = [
      {
        sessionId: 's1',
        turnKey: 'r2',
        endedAt: at(12, 30).toISOString(),
        fileCount: 1,
        undoneAt: null,
        undoneCount: null,
        running: false,
      },
    ];
    render(<Harness projectMarks={[]} />);
    const line = await screen.findByText('Changed 1 file');
    expect(follows(line, screen.getByText('second answer'))).toBe(true);
    host.turns = [];
  });

  it('says which provider answered when a fallback did (ADR 0033 §3)', async () => {
    main.marks = [
      { id: 'f1', at: at(11).toISOString(), kind: 'fell-back', provider: 'openrouter', modelId: 'x/model-a' },
    ];
    render(<Harness projectMarks={[]} />);
    expect(await screen.findByText('Using OpenRouter · model-a from here, a fallback')).toBeTruthy();
  });

  it('names who shared the model when a shared model answered', async () => {
    main.marks = [
      {
        id: 'f1',
        at: at(11).toISOString(),
        kind: 'fell-back',
        provider: 'peer',
        modelId: 'qwen3:14b',
        sharedBy: { person: 'Ada', circle: 'Friends' },
      },
    ];
    render(<Harness projectMarks={[]} />);
    expect(await screen.findByText('Using qwen3:14b from here, shared by Ada in Friends, a fallback')).toBeTruthy();
  });

  it('says when the primary answers again, naming who shares it', async () => {
    main.marks = [
      { id: 'r1', at: at(11).toISOString(), kind: 'recovered', provider: 'openrouter', modelId: 'x/model-a' },
      {
        id: 'r2',
        at: at(14).toISOString(),
        kind: 'recovered',
        provider: 'peer',
        modelId: 'qwen3:14b',
        sharedBy: { person: 'Ada', circle: 'Friends' },
      },
    ];
    render(<Harness projectMarks={[]} />);
    expect(await screen.findByText('Back on OpenRouter · model-a')).toBeTruthy();
    expect(screen.getByText("Back on Ada's qwen3:14b")).toBeTruthy();
  });

  it('draws a mark newer than every message after the last one', async () => {
    render(<Harness projectMarks={[move('m1', at(14).toISOString(), 'p2')]} />);
    const lastAnswer = await screen.findByText('second answer');
    const moved = document.querySelector('.wb-project-mark')!;
    expect(follows(moved, lastAnswer)).toBe(true);
  });

  it('leaves out a mark with no time', async () => {
    render(<Harness projectMarks={[move('m1', '', 'p2')]} />);
    await screen.findByText('second answer');
    expect(document.querySelector('.wb-project-mark')).toBeNull();
  });
});
