import { describe, expect, it } from 'vitest';
import type { KanbanTaskSummary } from '../../../../shared/types/hermesKanban';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import { elsewhereLine, mentionCounted, rowKey, scopeWaiting, waitingItems, type WaitingInput } from '../waitingModel';

const agent = (slug: string, displayName: string, builtIn = false) => ({
  slug,
  displayName,
  handle: slug,
  role: 'r',
  builtIn,
  createdAt: '2026-01-01T00:00:00.000Z',
});

const project = (id: string, hostPath: string) =>
  ({ id, name: id, hostPath, containerPath: `/workspace/${id}` }) as unknown as HermesProjectRecord;

const task = (over: Partial<KanbanTaskSummary>): KanbanTaskSummary => ({
  id: 't',
  title: 'Task',
  status: 'blocked',
  assignee: 'ada',
  workspaceKind: null,
  workspacePath: null,
  createdBySession: null,
  createdAt: 1,
  startedAt: null,
  completedAt: null,
  lastHeartbeatAt: null,
  claimExpires: null,
  blockKind: 'needs_input',
  failures: 0,
  ...over,
});

const base: WaitingInput = {
  clarify: [],
  tasks: [],
  mentions: [],
  agents: [agent('assistant', 'Marlow', true), agent('ada', 'Ada'), agent('mira', 'Mira')],
  channels: [
    { id: 'c-launch', slug: 'launch', title: 'launch', sessionId: 's-launch', memberSlugs: ['ada', 'mira'], createdAt: '', updatedAt: '', projectId: 'site' },
    { id: 'c-weekend', slug: 'weekend', title: 'weekend', sessionId: 's-weekend', memberSlugs: ['mira'], createdAt: '', updatedAt: '' },
  ],
  threads: [
    { id: 's-email', title: 'Launch email', kind: 'hermes', agentSlug: 'assistant', projectId: 'site' },
    { id: 's-trip', title: 'Trip', kind: 'hermes', agentSlug: 'assistant', projectId: null },
    { id: 's-tax', title: 'Receipts', kind: 'hermes', agentSlug: 'assistant', projectId: 'tax' },
    { id: 's-side', title: 'Logo sizes', kind: 'side', agentSlug: 'ada', projectId: 'site' },
  ],
  standingDmByAgent: { ada: 's-ada-dm' },
  projectThreadsByAgent: { ada: { site: 's-ada-site' } },
  projects: [project('site', '/Users/u/Sites/site'), project('tax', '/Users/u/Taxes')],
};

describe('waitingItems', () => {
  it('places a clarify question on its conversation and names the agent whose turn asked', () => {
    const items = waitingItems({
      ...base,
      clarify: [
        { rpcRequestId: 'r1', sessionId: 's-launch', questions: [{ qid: 'q0', question: 'which logo?', choices: [], multiSelect: false }] },
        { rpcRequestId: 'r2', sessionId: 's-email', questions: [] },
      ],
      runningTurns: [{ requestId: 'x', sessionIds: ['s-launch'], agentSlug: 'ada', startedAt: '' }],
    });
    expect(items).toEqual([
      expect.objectContaining({ row: { type: 'channel', id: 'c-launch' }, scope: 'site', who: 'Ada', line: 'Ada asked you: which logo?' }),
      expect.objectContaining({ row: { type: 'chat', id: 's-email' }, scope: 'site', who: 'Marlow', line: 'Marlow asked you a question' }),
    ]);
  });

  it('places a side chat in the scope of the agent thread it branched from, not its folder', () => {
    const [item] = waitingItems({
      ...base,
      threads: base.threads.map((t) =>
        t.id === 's-side' ? { ...t, branch: { parentId: 's-ada-dm', seededCount: 1, branchedAt: '' } } : t
      ),
      clarify: [{ rpcRequestId: 'r1', sessionId: 's-side', questions: [] }],
    });
    expect(item).toMatchObject({ row: { type: 'chat', id: 's-side' }, scope: null });
  });

  it('names a one-member channel’s agent, and says "An agent" when it can’t tell', () => {
    const items = waitingItems({
      ...base,
      clarify: [
        { rpcRequestId: 'r1', sessionId: 's-weekend', questions: [] },
        { rpcRequestId: 'r2', sessionId: 's-launch', questions: [] },
      ],
    });
    expect(items.map((i) => i.who)).toEqual(['Mira', 'An agent']);
  });

  it('puts an agent thread’s question on the agent’s row, in the thread’s own scope', () => {
    const items = waitingItems({
      ...base,
      clarify: [
        { rpcRequestId: 'home', sessionId: 's-ada-dm', questions: [] },
        { rpcRequestId: 'site', sessionId: 's-ada-site', questions: [] },
      ],
    });
    expect(items.map((i) => [i.key, rowKey(i.row), i.scope])).toEqual([
      ['clarify:home', 'agent:ada', null],
      ['clarify:site', 'agent:ada', 'site'],
    ]);
  });

  it('puts a question on an agent thread listed without a scope in every scope', () => {
    const [item] = waitingItems({
      ...base,
      standingDmByAgent: {},
      threads: [{ id: 's-old', title: 'DM · Ada', kind: 'dm', agentSlug: 'ada' }],
      clarify: [{ rpcRequestId: 'r', sessionId: 's-old', questions: [] }],
    });
    expect(item).toEqual(expect.objectContaining({ row: { type: 'agent', slug: 'ada' }, scope: 'every' }));
  });

  it('places a task on the chat that filed it, else on its assignee in the workspace’s project', () => {
    const items = waitingItems({
      ...base,
      tasks: [
        task({ id: 'filed', createdBySession: 's-tax', assignee: 'mira', title: 'Find the receipt photo' }),
        task({ id: 'loose', assignee: 'ada', workspacePath: '/Users/u/Sites/site/app', title: 'Pick a font' }),
        task({ id: 'scratch', assignee: 'default', status: 'review', blockKind: null, title: 'Check the draft' }),
        task({ id: 'running', status: 'running', blockKind: null }),
        task({ id: 'dependency', blockKind: 'dependency' }),
      ],
    });
    expect(items.map((i) => [i.key, rowKey(i.row), i.scope, i.line])).toEqual([
      ['task:filed', 'chat:s-tax', 'tax', 'Mira needs you: Find the receipt photo'],
      ['task:loose', 'agent:ada', 'site', 'Ada needs you: Pick a font'],
      ['task:scratch', 'agent:assistant', 'every', 'Marlow needs you: Check the draft'],
    ]);
  });

  it('places a mention reply on its channel', () => {
    const [item] = waitingItems({
      ...base,
      mentions: [
        { id: 'm1', channelId: 'c-weekend', channelSlug: 'weekend', sessionId: 's-weekend', agentSlug: 'mira', text: '@mira hi', at: '', status: 'replied', unseen: true, reply: { text: 'hi', at: '' } },
      ],
    });
    expect(item).toEqual(expect.objectContaining({ row: { type: 'channel', id: 'c-weekend' }, scope: null, line: 'Mira replied to your @-mention' }));
  });

  it('leaves out what has no row: an unknown session, a gone channel or agent', () => {
    const items = waitingItems({
      ...base,
      clarify: [{ rpcRequestId: 'r', sessionId: 'cron-session', questions: [] }],
      tasks: [task({ assignee: 'gone' })],
      mentions: [
        { id: 'm', channelId: 'c-gone', channelSlug: 'gone', sessionId: 's', agentSlug: 'ada', text: '', at: '', status: 'replied', unseen: true, reply: { text: '', at: '' } },
      ],
    });
    expect(items).toEqual([]);
  });

  it('orders clarify questions, then tasks, then mention replies', () => {
    const items = waitingItems({
      ...base,
      mentions: [
        { id: 'm', channelId: 'c-launch', channelSlug: 'launch', sessionId: 's-launch', agentSlug: 'ada', text: '', at: '', status: 'replied', unseen: true, reply: { text: '', at: '' } },
      ],
      tasks: [task({ createdBySession: 's-launch' })],
      clarify: [{ rpcRequestId: 'r', sessionId: 's-launch', questions: [] }],
    });
    expect(items.map((i) => i.kind)).toEqual(['clarify', 'task', 'mention']);
  });
});

describe('mentionCounted', () => {
  it('counts what the Mentions count does: unseen replies newer than the last visit', () => {
    const m = { id: 'm', channelId: 'c', channelSlug: 'c', sessionId: 's', agentSlug: 'a', text: '', at: '', status: 'replied' as const, unseen: true, reply: { text: '', at: '2026-12-01T00:00:00Z' } };
    expect(mentionCounted(m, 0)).toBe(true);
    expect(mentionCounted(m, Date.parse('2026-12-02T00:00:00Z'))).toBe(false);
    expect(mentionCounted({ ...m, unseen: false }, 0)).toBe(false);
    expect(mentionCounted({ ...m, reply: undefined, status: 'waiting' }, 0)).toBe(false);
  });
});

describe('scopeWaiting', () => {
  const items = waitingItems({
    ...base,
    clarify: [
      { rpcRequestId: 'r1', sessionId: 's-launch', questions: [{ qid: 'q0', question: 'which logo?', choices: [], multiSelect: false }] },
      { rpcRequestId: 'r2', sessionId: 's-ada-site', questions: [] },
    ],
    tasks: [
      task({ id: 'a', createdBySession: 's-tax', assignee: 'mira', title: 'Receipt photo' }),
      task({ id: 'b', createdBySession: 's-tax', assignee: 'mira', title: 'Second receipt' }),
    ],
    mentions: [
      { id: 'm', channelId: 'c-weekend', channelSlug: 'weekend', sessionId: 's-weekend', agentSlug: 'mira', text: '', at: '', status: 'replied', unseen: true, reply: { text: '', at: '' } },
    ],
  });

  it('counts this scope’s items, agent rows included, and lists the other scopes that wait', () => {
    const site = scopeWaiting(items, 'site');
    expect(site.here).toBe(2);
    expect([...site.byRow.keys()]).toEqual(['channel:c-launch', 'agent:ada']);
    expect([...site.elsewhere.keys()]).toEqual(['tax', null]);
    expect(elsewhereLine(site.elsewhere.get('tax') ?? [])).toBe('Mira needs you: Receipt photo · 1 more');
    expect(elsewhereLine(site.elsewhere.get(null) ?? [])).toBe('Mira replied to your @-mention');
  });

  it('gives Home its own items, leaving the agent’s project thread to its project', () => {
    const home = scopeWaiting(items, null);
    expect(home.here).toBe(1);
    expect([...home.byRow.keys()]).toEqual(['channel:c-weekend']);
    expect([...home.elsewhere.keys()]).toEqual(['site', 'tax']);
  });
});
