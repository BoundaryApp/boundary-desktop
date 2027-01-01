import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendEvent = vi.fn();
const buildCodingAccessRequest = vi.fn();
const noteChatToolCall = vi.fn();
const holdCodingAccessRequest = vi.fn();

vi.mock('../../../../ipc', () => ({ sendEvent: (...args: unknown[]) => sendEvent(...args) }));
vi.mock('../../coding/codingAccessRequests', () => ({
  buildCodingAccessRequest: (...args: unknown[]) => buildCodingAccessRequest(...args),
  isCodingTaskTool: (name: string) => name.endsWith('coding_start_task'),
}));
vi.mock('../../coding/pendingCodingAccess', () => ({
  holdCodingAccessRequest: (...args: unknown[]) => holdCodingAccessRequest(...args),
}));
vi.mock('../hermesChatProjects', () => ({ conversationProjectId: (id: string) => `project-of-${id}` }));
vi.mock('../../../addons/bitwardenRuntime', () => ({ noteChatToolCall: (name: string) => noteChatToolCall(name) }));

const { OpenToolCalls, onToolComplete, toolPayload } = await import('../hermesToolReactions');

const sender = { id: 1 } as never;

describe('toolPayload', () => {
  it('reads a tool event, with the defaults the chat shows for missing fields', () => {
    expect(toolPayload(undefined, 3)).toEqual({
      toolId: 'tool-3',
      name: 'tool',
      args: undefined,
      paths: [],
      summary: undefined,
      resultText: undefined,
      durationSec: undefined,
    });
    expect(
      toolPayload(
        {
          tool_id: 't1',
          name: 'read_file',
          args: { path: '/work/notes.md' },
          duration_s: 1.5,
          summary: null,
          result_text: 'ok',
        },
        1
      )
    ).toEqual({
      toolId: 't1',
      name: 'read_file',
      args: { path: '/work/notes.md' },
      paths: ['/work/notes.md'],
      summary: undefined,
      resultText: 'ok',
      durationSec: 1.5,
    });
  });

  it('drops a duration that is not a number', () => {
    expect(toolPayload({ duration_s: '2' }, 1).durationSec).toBeUndefined();
  });
});

describe('onToolComplete', () => {
  beforeEach(() => {
    sendEvent.mockReset();
    buildCodingAccessRequest.mockReset().mockReturnValue(null);
    noteChatToolCall.mockReset();
    holdCodingAccessRequest.mockReset().mockReturnValue(true);
  });

  const complete = (payload: Record<string, unknown>) =>
    onToolComplete({ sender, requestId: 'req-1', sessionId: 'sess-1', turnToolNames: [], tool: toolPayload(payload, 1) });

  it('reads needs_access from the result Hermes sends outside verbose mode', () => {
    const body = { ok: false, needs_access: true, path: '/elsewhere' };
    complete({ name: 'mcp__opencode__coding_start_task', args: { directory: '/elsewhere' }, result: { result: JSON.stringify(body) } });
    expect(JSON.parse(buildCodingAccessRequest.mock.calls[0][0].resultText)).toEqual(body);
  });

  it('asks for coding access when the tool hit a folder outside the coding folders', () => {
    buildCodingAccessRequest.mockReturnValue({ path: '/elsewhere' });
    complete({ name: 'coding_start_task', args: { cwd: '/elsewhere' }, summary: 'shown', result_text: 'raw' });
    expect(buildCodingAccessRequest).toHaveBeenCalledWith({
      toolName: 'coding_start_task',
      resultText: 'raw',
      args: { cwd: '/elsewhere' },
      sessionId: 'sess-1',
      requestId: 'req-1',
      projectId: 'project-of-sess-1',
    });
    expect(sendEvent).toHaveBeenCalledWith(sender, 'coding-folders:access-request', { path: '/elsewhere' });
  });

  it('holds the request, and sends nothing when its turn already asked for the path', () => {
    buildCodingAccessRequest.mockReturnValue({ path: '/elsewhere' });
    holdCodingAccessRequest.mockReturnValue(false);
    complete({ name: 'coding_start_task', result_text: 'raw' });
    expect(holdCodingAccessRequest).toHaveBeenCalledWith({ path: '/elsewhere' });
    expect(sendEvent).not.toHaveBeenCalled();
  });

  it('reads the summary when the tool sent no result, and sends nothing when no access is needed', () => {
    complete({ name: 'read_file', summary: 'shown' });
    expect(buildCodingAccessRequest).toHaveBeenCalledWith(
      expect.objectContaining({ resultText: 'shown', args: null })
    );
    expect(sendEvent).not.toHaveBeenCalled();
  });

  it("notes the agent's Bitwarden login request, and no other tool", async () => {
    complete({ name: 'read_file' });
    complete({ name: 'bitwarden_request_access' });
    await vi.waitFor(() => expect(noteChatToolCall).toHaveBeenCalledTimes(1));
    expect(noteChatToolCall).toHaveBeenCalledWith('bitwarden_request_access');
  });
});

describe('OpenToolCalls', () => {
  it('keys a complete without tool_id to the oldest open call of its tool', () => {
    // Two parallel calls with no tool_id start as tool-1 and tool-2; their completes arrive
    // after both starts, when the turn's counter reads 2.
    const open = new OpenToolCalls();
    open.start(toolPayload({ name: 'skill_manage' }, 1));
    open.start(toolPayload({ name: 'web_search' }, 2));
    open.start(toolPayload({ name: 'skill_manage' }, 3));
    expect(open.complete({ name: 'web_search' }, 'tool-3')).toBe('tool-2');
    expect(open.complete({ name: 'skill_manage' }, 'tool-3')).toBe('tool-1');
    expect(open.complete({ name: 'skill_manage' }, 'tool-3')).toBe('tool-3');
    // Nothing open: the turn's own key.
    expect(open.complete({ name: 'skill_manage' }, 'tool-3')).toBe('tool-3');
  });

  it('keeps Hermes\'s tool_id and closes that call', () => {
    const open = new OpenToolCalls();
    open.start(toolPayload({ tool_id: 'a', name: 'x' }, 1));
    open.start(toolPayload({ tool_id: 'b', name: 'x' }, 2));
    expect(open.complete({ tool_id: 'b', name: 'x' }, 'tool-2')).toBe('b');
    expect(open.complete({ name: 'x' }, 'tool-2')).toBe('a');
  });

  it('reads an empty tool_id as missing', () => {
    const open = new OpenToolCalls();
    open.start(toolPayload({ tool_id: '', name: 'x' }, 1));
    open.start(toolPayload({ tool_id: '', name: 'x' }, 2));
    expect(open.complete({ tool_id: '', name: 'x' }, 'tool-2')).toBe('tool-1');
  });
});
