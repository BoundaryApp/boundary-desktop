import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { AssistantRuntimeProvider, useLocalRuntime } from '@assistant-ui/react';

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));

stubElectronAPI({
  hermesChat: {
    listPendingCredentialRequests: async (): Promise<HermesChatCredentialRequestEvent[]> => [],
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
  projects: {
    completePath: vi.fn().mockResolvedValue({ success: true, items: [] }),
  },
});

vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';
import { openMenu } from '@boundaryapp/ui/testing';
import type {
  HermesChatBreakdownResult,
  HermesChatCredentialRequestEvent,
  HermesConversationKind,
} from '../../../../shared/types/hermesChat';
import type { AgentProfile } from '../../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';

const hermes: AgentProfile = {
  slug: 'assistant',
  displayName: 'Hermes',
  handle: 'Hermes',
  role: 'Default agent on this machine.',
  builtIn: true,
  createdAt: '1970-01-01T00:00:00.000Z',
};
const ana: AgentProfile = {
  slug: 'ana',
  displayName: 'Ana',
  handle: 'Ana',
  role: 'Researcher',
  builtIn: false,
  createdAt: '2026-09-22T00:00:00.000Z',
};
const room: ChannelRecord = {
  id: 'ch1',
  slug: 'research',
  title: 'research',
  sessionId: 's-room',
  memberSlugs: [],
  createdAt: '2026-09-23T00:00:00.000Z',
  updatedAt: '2026-09-23T00:00:00.000Z',
};

const adapter = {
  async *run() {
    yield { content: [{ type: 'text' as const, text: 'ok' }] };
  },
};

const Head: React.FC<{
  kind: HermesConversationKind;
  title: string;
  agent: AgentProfile | null;
  handlers: Record<string, () => void>;
  /** Filed under a project: the header shows project / title with the title menu. */
  filed?: boolean;
  agents?: AgentProfile[];
}> = ({ kind, title, agent, handlers, filed = false, agents = [hermes, ana] }) => {
  const runtime = useLocalRuntime(adapter);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <WorkbenchThread
        sessionId="s1"
        threadTitle={title}
        agent={agent}
        kind={kind}
        channel={kind === 'channel' ? room : null}
        agents={agents}
        activeProject={null}
        projects={[]}
        activeProjectId={null}
        onMoveProject={filed ? () => undefined : undefined}
        toolsEnabled
        onToolsEnabledChange={() => undefined}
        onSelectProject={() => undefined}
        onClearProject={() => undefined}
        onNewProject={() => undefined}
        onCreateAgentFromDraft={() => undefined}
        onEditAgentDraft={() => undefined}
        onNewChat={handlers.newChat}
        onMakeChannel={handlers.makeChannel}
        onOpenAgentDm={handlers.openDm}
        onAddAgentToChannel={handlers.addToChannel}
      />
    </AssistantRuntimeProvider>
  );
};

const handlers = () => ({
  newChat: vi.fn(),
  makeChannel: vi.fn(),
  openDm: vi.fn(),
  addToChannel: vi.fn(),
});

describe('thread header names the kind (ADR 0023)', () => {
  afterEach(() => cleanup());

  it('Hermes chat: title, kind line, New chat and Make channel', () => {
    const h = handlers();
    render(<Head kind="hermes" title="Plan the launch" agent={hermes} handlers={h} />);
    expect(screen.getByText('Plan the launch')).toBeTruthy();
    expect(screen.getByText('Hermes chat')).toBeTruthy();
    expect(document.querySelector('.wb-thread-head .wb-kind-mark.is-hermes')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    fireEvent.click(screen.getByRole('button', { name: 'Make channel' }));
    expect(h.newChat).toHaveBeenCalled();
    expect(h.makeChannel).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Add to channel' })).toBeNull();
    expect(screen.getByPlaceholderText('Ask Hermes anything')).toBeTruthy();
  });

  it('Filed Hermes chat: Make channel once, in the title menu', () => {
    const h = handlers();
    render(<Head kind="hermes" title="Plan the launch" agent={hermes} handlers={h} filed />);
    expect(screen.queryByRole('button', { name: 'Make channel' })).toBeNull();
    openMenu(screen.getByRole('button', { name: /Plan the launch/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Make channel' }));
    expect(h.makeChannel).toHaveBeenCalledTimes(1);
  });

  it('marks the built-in agent in the @ menu by builtIn, as the speaker line does', async () => {
    const house: AgentProfile = { ...hermes, slug: 'house', displayName: 'House' };
    render(<Head kind="dm" title="Ana" agent={ana} handlers={handlers()} agents={[house, ana]} />);
    const input = screen.getByPlaceholderText(/Message/) as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '@');
      fireEvent.input(input);
    });
    const menu = await screen.findByRole('listbox', { name: 'Mention' });
    const row = within(menu).getByRole('option', { name: /House/ });
    expect(row.querySelector('.wb-kind-mark.is-hermes')).toBeTruthy();
  });

  it('DM: agent name, one ongoing thread, Add to channel only', () => {
    const h = handlers();
    render(<Head kind="dm" title="Ana" agent={ana} handlers={h} />);
    expect(screen.getByText('Direct message · one ongoing thread')).toBeTruthy();
    expect(document.querySelector('.wb-thread-head .wb-kind-mark.is-dm')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Make channel' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add to channel' }));
    expect(h.addToChannel).toHaveBeenCalled();
  });

  it('Side chat: its own kind line and Open DM with the agent', () => {
    const h = handlers();
    render(<Head kind="side" title="Pricing · branch" agent={ana} handlers={h} />);
    expect(screen.getByText('Side chat with Ana')).toBeTruthy();
    expect(document.querySelector('.wb-thread-head .wb-kind-mark.is-side')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open DM with Ana' }));
    expect(h.openDm).toHaveBeenCalled();
    expect(screen.getByPlaceholderText('Message Ana · side chat')).toBeTruthy();
  });

  it('Channel: #slug and the room rule', () => {
    render(<Head kind="channel" title="#research" agent={null} handlers={handlers()} />);
    expect(screen.getByText('#research')).toBeTruthy();
    expect(screen.getByText('Channel · posts are for the room, @ asks someone now')).toBeTruthy();
    expect(document.querySelector('.wb-thread-head .wb-kind-mark.is-channel')).toBeTruthy();
  });
});

const RoomLog: React.FC<{ focusText?: string; initialQuote?: string }> = ({
  focusText,
  initialQuote,
}) => {
  const runtime = useLocalRuntime(adapter, {
    initialMessages: [
      { role: 'user', content: '@Ana which vendors publish pricing?' },
      { role: 'assistant', content: 'Two of them.', metadata: { custom: { agentSlug: 'ana' } } },
      { role: 'assistant', content: 'Confirmed.', metadata: { custom: { agentSlug: 'assistant' } } },
    ],
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <WorkbenchThread
        sessionId="s-room"
        threadTitle="#research"
        agent={null}
        kind="channel"
        channel={{ ...room, memberSlugs: ['assistant', 'ana'] }}
        agents={[hermes, ana]}
        activeProject={null}
        projects={[]}
        activeProjectId={null}
        toolsEnabled
        onToolsEnabledChange={() => undefined}
        onSelectProject={() => undefined}
        onClearProject={() => undefined}
        onNewProject={() => undefined}
        onCreateAgentFromDraft={() => undefined}
        onEditAgentDraft={() => undefined}
        focusText={focusText}
        initialQuote={initialQuote}
      />
    </AssistantRuntimeProvider>
  );
};

const LiveWake: React.FC<{ voice?: string }> = ({ voice }) => {
  const runtime = useLocalRuntime(adapter, {
    initialMessages: [
      { role: 'user', content: '@Ana check pricing' },
      {
        role: 'assistant',
        content: 'Two vendors.\n\nConfirmed.',
        metadata: {
          custom: {
            agentSlug: 'ana',
            segments: [
              { agentSlug: 'ana', text: 'Two vendors.', ...(voice ? { writingVoiceName: voice } : {}) },
              { agentSlug: 'assistant', text: 'Confirmed.' },
            ],
          },
        },
      },
    ],
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <WorkbenchThread
        sessionId="s-room"
        threadTitle="#research"
        agent={null}
        kind="channel"
        channel={{ ...room, memberSlugs: ['assistant', 'ana'] }}
        agents={[hermes, ana]}
        activeProject={null}
        projects={[]}
        activeProjectId={null}
        toolsEnabled
        onToolsEnabledChange={() => undefined}
        onSelectProject={() => undefined}
        onClearProject={() => undefined}
        onNewProject={() => undefined}
        onCreateAgentFromDraft={() => undefined}
        onEditAgentDraft={() => undefined}
      />
    </AssistantRuntimeProvider>
  );
};

describe('rooms name each reply’s own speaker (ADR 0023 §9)', () => {
  afterEach(() => cleanup());

  it('labels replies by who spoke, with their mark', () => {
    render(<RoomLog />);
    const who = [...document.querySelectorAll('.wb-msg.is-assistant .wb-who')];
    expect(who.map((el) => el.textContent)).toEqual(['Ana', 'Hermes']);
    expect(who[0].querySelector('.wb-kind-mark.is-dm')).toBeTruthy();
    expect(who[1].querySelector('.wb-kind-mark.is-hermes')).toBeTruthy();
  });

  it('names each speaker in a live wake that has not reloaded yet (ADR 0010 §1)', () => {
    render(<LiveWake />);
    expect(document.querySelectorAll('.wb-msg.is-assistant')).toHaveLength(1);
    const who = [...document.querySelectorAll('.wb-msg.is-assistant .wb-who')];
    expect(who.map((el) => el.textContent)).toEqual(['Ana', 'Hermes']);
    expect(who[1].querySelector('.wb-kind-mark.is-hermes')).toBeTruthy();
    expect(screen.getByText('Two vendors.')).toBeTruthy();
    expect(screen.getByText('Confirmed.')).toBeTruthy();
  });

  it("says which writing voice each speaker wrote in, beside its name", () => {
    render(<LiveWake voice="News" />);
    const sections = [...document.querySelectorAll('.wb-msg.is-assistant .wb-who')];
    expect(sections.map((el) => el.querySelector('.wb-reply-voice')?.textContent ?? null)).toEqual([
      'In News voice',
      null,
    ]);
  });

  it('describes Hermes as the default agent in the room @ menu', async () => {
    render(<RoomLog />);
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '@' } });
    const menu = await screen.findByRole('listbox', { name: 'Mention' });
    expect(within(menu).getByText('Default agent · member · address now')).toBeTruthy();
    expect(within(menu).getByText('Member · address now')).toBeTruthy();
  });
});

const RoomWithoutAna: React.FC<{ onAddChannelMember: (slug: string) => Promise<boolean> }> = ({
  onAddChannelMember,
}) => {
  const runtime = useLocalRuntime(adapter);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <WorkbenchThread
        sessionId="s-room"
        threadTitle="#research"
        agent={null}
        kind="channel"
        channel={{ ...room, memberSlugs: ['assistant'] }}
        agents={[hermes, ana]}
        activeProject={null}
        projects={[]}
        activeProjectId={null}
        toolsEnabled
        onToolsEnabledChange={() => undefined}
        onSelectProject={() => undefined}
        onClearProject={() => undefined}
        onNewProject={() => undefined}
        onCreateAgentFromDraft={() => undefined}
        onEditAgentDraft={() => undefined}
        onAddChannelMember={onAddChannelMember}
      />
    </AssistantRuntimeProvider>
  );
};

describe('@ someone not in the room adds them (ADR 0010 §5)', () => {
  afterEach(() => cleanup());

  async function chooseAna() {
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'ask @' } });
    const menu = await screen.findByRole('listbox', { name: 'Mention' });
    const row = within(menu).getByRole('option', { name: /Ana.*Not in channel/ });
    await act(async () => {
      fireEvent.click(row);
    });
    return box;
  }

  it('adds them, then inserts the mention', async () => {
    const add = vi.fn(async () => true);
    render(<RoomWithoutAna onAddChannelMember={add} />);
    const box = await chooseAna();
    expect(add).toHaveBeenCalledWith('ana');
    expect(box.value).toBe('ask @Ana ');
  });

  it('inserts nothing when the add fails', async () => {
    render(<RoomWithoutAna onAddChannelMember={async () => false} />);
    const box = await chooseAna();
    expect(box.value).toBe('ask @');
  });
});

describe('Mentions hand-offs into a conversation (ADR 0023 §6)', () => {
  afterEach(() => cleanup());

  it('marks the message Open in #room came for', async () => {
    render(<RoomLog focusText="which vendors publish pricing" />);
    await waitFor(() => expect(document.querySelector('.wb-msg.is-user.is-focused')).toBeTruthy());
    expect(document.querySelector('.wb-msg.is-user.is-focused')?.textContent).toContain(
      'which vendors publish pricing'
    );
  });

  /**
   * Where the log is once it has settled. assistant-ui puts a transcript at its end a frame after
   * it mounts, and again when its content first gets a size. jsdom has no layout, so the log's
   * scrolling is stood in for: 1500 is its end and the message is at 300.
   */
  async function settledTop(focusText: string): Promise<number | undefined> {
    const proto = HTMLElement.prototype;
    const MESSAGE_AT = 300;
    const tops = new WeakMap<Element, number>();
    const setTop = (el: Element, top: number) => {
      tops.set(el, Math.min(top, 2000 - 500));
      // A browser sends scroll events at the start of the next frame.
      requestAnimationFrame(() => el.dispatchEvent(new Event('scroll')));
    };
    const spies = [
      vi.spyOn(proto, 'scrollHeight', 'get').mockReturnValue(2000),
      vi.spyOn(proto, 'clientHeight', 'get').mockReturnValue(500),
      vi.spyOn(proto, 'scrollTop', 'get').mockImplementation(function (this: Element) {
        return tops.get(this) ?? 0;
      }),
    ];
    const { scrollTo, scrollIntoView } = proto;
    proto.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
      if (typeof options === 'object') setTop(this, options.top ?? 0);
    } as typeof proto.scrollTo;
    proto.scrollIntoView = function (this: Element) {
      const log = this.closest('.wb-log');
      if (log) setTop(log, MESSAGE_AT);
    };
    try {
      render(<RoomLog focusText={focusText} />);
      for (let i = 0; i < 5; i += 1) {
        await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      }
      return document.querySelector('.wb-log')?.scrollTop;
    } finally {
      for (const spy of spies) spy.mockRestore();
      proto.scrollTo = scrollTo;
      proto.scrollIntoView = scrollIntoView;
    }
  }

  it('stays at the message once the transcript has settled', async () => {
    expect(await settledTop('which vendors publish pricing')).toBe(300);
  });

  it('goes to the end when the message isn’t there', async () => {
    expect(await settledTop('a message nobody sent')).toBe(1500);
  });

  it('puts a handed-over exchange in the quote chip', () => {
    render(<RoomLog initialQuote="In #research you asked: @Ana pricing?" />);
    expect(screen.getByText('In #research you asked: @Ana pricing?')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove quote' })).toBeTruthy();
  });
});

const RoomInProject: React.FC = () => {
  const runtime = useLocalRuntime(adapter);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <WorkbenchThread
        sessionId="s-room"
        threadTitle="#research"
        agent={null}
        kind="channel"
        // Ana is a member of the room but was taken out of its project.
        channel={{ ...room, projectId: 'p1', memberSlugs: ['assistant', 'ana'] }}
        agents={[hermes, ana]}
        projectAgents={{ since: '2026-12-01T00:00:00.000Z', byProject: { p1: [] }, newAgents: [] }}
        activeProject={null}
        projects={[]}
        activeProjectId={null}
        toolsEnabled
        onToolsEnabledChange={() => undefined}
        onSelectProject={() => undefined}
        onClearProject={() => undefined}
        onNewProject={() => undefined}
        onCreateAgentFromDraft={() => undefined}
        onEditAgentDraft={() => undefined}
      />
    </AssistantRuntimeProvider>
  );
};

describe("@ in a project's channel (quiet start decision 8)", () => {
  afterEach(() => cleanup());

  it('offers only agents in the project', async () => {
    render(<RoomInProject />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '@' } });
    const menu = await screen.findByRole('listbox', { name: 'Mention' });
    expect(within(menu).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('Hermes'),
    ]);
  });
});
