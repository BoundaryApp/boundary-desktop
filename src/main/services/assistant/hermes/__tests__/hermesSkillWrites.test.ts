import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolCompleteContext, ToolPayload } from '../hermesToolReactions';

const sendEvent = vi.fn();
const broadcast = vi.fn();
const dispatch = vi.fn();

vi.mock('../../../../ipc', () => ({
  sendEvent: (...args: unknown[]) => sendEvent(...args),
}));
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
vi.mock('../../../windows', () => ({ broadcast: (...args: unknown[]) => broadcast(...args) }));
vi.mock('../hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({
    dispatchProfileCommand: (...args: unknown[]) => dispatch(...args),
    storedSessionId: (id: string) => (id === 'runtime-1' || id === 'runtime-old' ? 'stored-1' : id),
    runtimeSessionId: (id: string) => (id === 'stored-1' ? 'runtime-1' : null),
  }),
}));

const { noteStagedSkillWrite, listStagedSkillWrites, resolveStagedSkillWrite, clearStagedSkillWrites } =
  await import('../hermesSkillWrites');

const sender = { id: 1 } as never;
const args = {
  operations: [
    {
      action: 'create',
      name: 'tidy',
      content: '---\nname: tidy\ndescription: Tidy\n---\nbody',
    },
    {
      action: 'write_file',
      name: 'tidy',
      file_path: 'references/a.md',
      file_content: 'A',
    },
  ],
};

function tool(over: Partial<ToolPayload> = {}): ToolPayload {
  return {
    toolId: 't1',
    name: 'skill_manage',
    args,
    paths: [],
    summary: undefined,
    resultText: undefined,
    result: { success: true, staged: true, pending_id: 'ab12cd34' },
    durationSec: undefined,
    ...over,
  };
}

function context(over: Partial<ToolCompleteContext> = {}): ToolCompleteContext {
  return {
    sender,
    requestId: 'req-1',
    sessionId: 'runtime-1',
    profile: null,
    turnToolNames: ['skill_manage'],
    tool: tool(),
    ...over,
  };
}

/** Hermes's replies by command arg: `pending` lists `pending`, `diff <id>` returns `diffs[id]`. */
function hermes(pending: Array<[string, string, boolean?]>, diffs: Record<string, string> = {}) {
  dispatch.mockImplementation(async (_name: string, arg: string) => {
    if (arg === 'pending') {
      if (!pending.length) return { output: 'No pending skills writes.' };
      return {
        output: [
          `Pending skills writes (${pending.length}):`,
          ...pending.map(([id, summary, auto]) => `  ${id}${auto ? ' [auto]' : ''}  ${summary}`),
          '',
          'Apply: /skills approve <id>   Reject: /skills reject <id>',
          'Review full diff: /skills diff <id>',
        ].join('\n'),
      };
    }
    const id = arg.replace(/^diff /, '');
    if (arg.startsWith('diff ')) {
      return {
        output:
          id in diffs
            ? `# Pending skill write ${id}: x\n\n${diffs[id]}`
            : `No pending skill write with id '${id}'.`,
      };
    }
    return { output: 'Approved 1 skills write(s).' };
  });
}

beforeEach(() => {
  sendEvent.mockReset();
  broadcast.mockReset();
  dispatch.mockReset();
  clearStagedSkillWrites();
  // Hermes holds whatever the test staged, unless a test says otherwise.
  hermes([['ab12cd34', "create 'tidy'"]]);
});

describe('noteStagedSkillWrite', () => {
  it('parks a staged write and sends it once', async () => {
    noteStagedSkillWrite(context());
    expect(sendEvent).toHaveBeenCalledTimes(1);
    const [, channel, write] = sendEvent.mock.calls[0];
    expect(channel).toBe('hermes-chat:skill-write');
    expect(write).toMatchObject({
      pendingId: 'ab12cd34',
      sessionId: 'runtime-1',
      requestId: 'req-1',
      readWeb: false,
    });
    expect(write.ops.map((op: { action: string }) => op.action)).toEqual(['create', 'write_file']);
    expect(await listStagedSkillWrites('stored-1', null)).toHaveLength(1);
  });

  it('ignores a write that was not staged and other tools', async () => {
    hermes([]);
    noteStagedSkillWrite(
      context({
        tool: tool({ result: { success: true, message: 'Skill created' } }),
      })
    );
    noteStagedSkillWrite(context({ tool: tool({ name: 'write_file' }) }));
    expect(sendEvent).not.toHaveBeenCalled();
    expect(await listStagedSkillWrites('runtime-1', null)).toEqual([]);
  });

  it('marks a turn that read the web', () => {
    noteStagedSkillWrite(context({ turnToolNames: ['web_extract', 'skill_manage'] }));
    expect(sendEvent.mock.calls[0][2].readWeb).toBe(true);
  });

  it('uses the args from tool.start when tool.complete has none', () => {
    noteStagedSkillWrite(context({ tool: tool({ args: undefined }), startArgs: args }));
    expect(sendEvent.mock.calls[0][2].ops).toHaveLength(2);
  });
});

describe('a write staged under an earlier runtime id', () => {
  it('is listed for the chat and answered in its profile', async () => {
    noteStagedSkillWrite(context({ sessionId: 'runtime-old' }));
    expect(await listStagedSkillWrites('stored-1', null)).toHaveLength(1);
    expect(await listStagedSkillWrites('runtime-1', null)).toHaveLength(1);
    await resolveStagedSkillWrite({ pendingId: 'ab12cd34', choice: 'approve' });
    expect(dispatch).toHaveBeenLastCalledWith('skills', 'approve ab12cd34', null);
  });
});

describe('operations the card cannot show', () => {
  it('counts them', () => {
    noteStagedSkillWrite(
      context({
        tool: tool({ args: { operations: [...args.operations, { action: 'launch', name: 'tidy' }, 'junk'] } }),
      })
    );
    expect(sendEvent.mock.calls[0][2]).toMatchObject({ unreadableOps: 2 });
    expect(sendEvent.mock.calls[0][2].ops).toHaveLength(2);
  });

  it('reads empty complete args as missing', () => {
    noteStagedSkillWrite(context({ tool: tool({ args: {} }), startArgs: args }));
    expect(sendEvent.mock.calls[0][2]).toMatchObject({ unreadableOps: 0 });
    expect(sendEvent.mock.calls[0][2].ops).toHaveLength(2);
  });
});

describe('resolveStagedSkillWrite', () => {
  it('approves in the write\'s profile, unparks on saved and tells every window', async () => {
    noteStagedSkillWrite(context({ profile: 'ana' }));
    dispatch.mockResolvedValue({ output: 'Approved 1 skills write(s).' });
    await expect(resolveStagedSkillWrite({ pendingId: 'ab12cd34', choice: 'approve' })).resolves.toBe('saved');
    expect(dispatch).toHaveBeenCalledWith('skills', 'approve ab12cd34', 'ana');
    expect(broadcast).toHaveBeenCalledWith('hermes-chat:skill-write-cleared', { pendingId: 'ab12cd34' });
    hermes([]);
    expect(await listStagedSkillWrites('runtime-1', 'ana')).toEqual([]);
  });

  it('keeps the write when Hermes fails it or the request throws, and sends it only once', async () => {
    noteStagedSkillWrite(context());
    dispatch.mockResolvedValueOnce({
      output: 'Approved 0 skills write(s).\nFailed:\n  ab12cd34: name exists',
    });
    await expect(resolveStagedSkillWrite({ pendingId: 'ab12cd34', choice: 'approve' })).resolves.toEqual({
      failed: 'name exists',
    });
    dispatch.mockRejectedValueOnce(new Error('socket closed'));
    await expect(resolveStagedSkillWrite({ pendingId: 'ab12cd34', choice: 'approve' })).resolves.toEqual({
      failed: 'socket closed',
    });
    // No retry after the failed request: a retried approve that had landed would read as gone.
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(broadcast).not.toHaveBeenCalled();
    hermes([['ab12cd34', "create 'tidy'"]]);
    expect(await listStagedSkillWrites('runtime-1', null)).toHaveLength(1);
  });

  it('unparks a write already handled elsewhere, and answers gone for an unknown id', async () => {
    noteStagedSkillWrite(context());
    dispatch.mockResolvedValue({ output: "No pending skills write with id 'ab12cd34'." });
    await expect(resolveStagedSkillWrite({ pendingId: 'ab12cd34', choice: 'reject' })).resolves.toBe('gone');
    expect(broadcast).toHaveBeenCalledWith('hermes-chat:skill-write-cleared', { pendingId: 'ab12cd34' });
    await expect(resolveStagedSkillWrite({ pendingId: 'ffffffff', choice: 'reject' })).resolves.toBe('gone');
  });
});

describe('reconciling with /skills pending', () => {
  it('recovers a write Hermes holds that no turn reported, with its diff, in every chat of the profile', async () => {
    hermes([['ee11ff22', "create 'notes' — Notes (40 chars)", false]], {
      ee11ff22: '---\nname: notes\n---\nBody',
    });
    const [write] = await listStagedSkillWrites('chat-a', 'ana');
    expect(dispatch).toHaveBeenCalledWith('skills', 'pending', 'ana');
    expect(dispatch).toHaveBeenCalledWith('skills', 'diff ee11ff22', 'ana');
    expect(write).toMatchObject({
      pendingId: 'ee11ff22',
      sessionId: 'chat-a',
      ops: [],
      recovered: { summary: "create 'notes' — Notes (40 chars)", diff: '---\nname: notes\n---\nBody', background: false },
    });
    // Held now: another chat of the profile shows it without asking for the diff again.
    dispatch.mockClear();
    expect((await listStagedSkillWrites('chat-b', 'ana')).map((w) => w.sessionId)).toEqual(['chat-b']);
    expect(dispatch).toHaveBeenCalledTimes(1);
    // Another profile's chats don't.
    hermes([]);
    expect(await listStagedSkillWrites('chat-c', null)).toEqual([]);
  });

  it('answers a recovered write in its profile', async () => {
    hermes([['ee11ff22', "delete skill 'old'"]], { ee11ff22: "delete skill 'old'" });
    await listStagedSkillWrites('chat-a', 'ana');
    dispatch.mockResolvedValue({ output: "Rejected pending skills write 'ee11ff22'." });
    await expect(resolveStagedSkillWrite({ pendingId: 'ee11ff22', choice: 'reject' })).resolves.toBe('discarded');
    expect(dispatch).toHaveBeenLastCalledWith('skills', 'reject ee11ff22', 'ana');
  });

  it('marks a background review\'s write', async () => {
    hermes([['ee11ff22', "patch 'tidy' SKILL.md (+1/-1 lines)", true]], { ee11ff22: '--- a/SKILL.md' });
    const [write] = await listStagedSkillWrites('chat-a', null);
    expect(write.recovered?.background).toBe(true);
  });

  it('drops a held write Hermes no longer lists, and tells every window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    noteStagedSkillWrite(context());
    vi.setSystemTime(2_000);
    hermes([]);
    expect(await listStagedSkillWrites('runtime-1', null)).toEqual([]);
    expect(broadcast).toHaveBeenCalledWith('hermes-chat:skill-write-cleared', { pendingId: 'ab12cd34' });
    vi.useRealTimers();
  });

  it('keeps a write staged while the list was in flight', async () => {
    let answer: (value: { output: string }) => void = () => {};
    dispatch.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const listing = listStagedSkillWrites('runtime-1', null);
    noteStagedSkillWrite(context());
    answer({ output: 'No pending skills writes.' });
    expect(await listing).toHaveLength(1);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('skips a record that went while its diff was asked for', async () => {
    hermes([['ee11ff22', "create 'x'"]]);
    expect(await listStagedSkillWrites('chat-a', null)).toEqual([]);
  });

  it('keeps what main holds when Hermes fails or answers something else', async () => {
    noteStagedSkillWrite(context());
    dispatch.mockRejectedValueOnce(new Error('socket closed'));
    expect(await listStagedSkillWrites('runtime-1', null)).toHaveLength(1);
    dispatch.mockResolvedValueOnce({ output: 'Skill write approval is off (skills.write_approval).' });
    expect(await listStagedSkillWrites('runtime-1', null)).toHaveLength(1);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('asks Hermes once for two lists of the same profile at the same time', async () => {
    hermes([]);
    await Promise.all([listStagedSkillWrites('chat-a', 'ana'), listStagedSkillWrites('chat-b', 'ana')]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
