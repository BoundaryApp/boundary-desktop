import { describe, expect, it } from 'vitest';
import { mapTranscriptMessages } from '../hermesTranscriptMap';

describe('mapTranscriptMessages', () => {
  it('puts what a turn sent outside on its last reply, as kinds, counts and hosts', () => {
    const mapped = mapTranscriptMessages([
      { role: 'user', text: 'plan a trip' },
      { role: 'assistant', text: 'Looking.' },
      { role: 'tool', name: 'mcp__searxng__searxng_web_search', args: { query: 'hotels in Lisbon' } },
      { role: 'tool', name: 'mcp__searxng__web_url_read', args: { url: 'https://visit.example/lisbon' } },
      { role: 'assistant', text: 'Here are three.' },
      { role: 'tool', name: 'read_file', args: { path: 'notes.md' } },
      { role: 'user', text: 'thanks' },
      { role: 'tool', name: 'memory', args: { content: 'likes Lisbon' } },
      { role: 'assistant', text: 'Saved.' },
    ]);
    expect(mapped.map((m) => m.crossings)).toEqual([
      undefined,
      undefined,
      [
        { kind: 'web-search', zone: 'outside', count: 1, hosts: [] },
        { kind: 'page-read', zone: 'outside', count: 1, hosts: ['visit.example'] },
      ],
      undefined,
      // A turn that stayed inside gets none.
      undefined,
    ]);
    expect(JSON.stringify(mapped)).not.toContain('hotels in Lisbon');
  });

  it('counts tool rows stored after the turn’s last reply text', () => {
    const mapped = mapTranscriptMessages([
      { role: 'user', text: 'look it up' },
      { role: 'assistant', text: 'Done.' },
      { role: 'tool', name: 'web_search', args: { query: 'x' } },
    ]);
    expect(mapped[1].crossings).toEqual([{ kind: 'web-search', zone: 'outside', count: 1, hosts: [] }]);
  });

  it('keeps the stored time and durable row id', () => {
    expect(
      mapTranscriptMessages([
        { role: 'user', text: 'hi', timestamp: 1767225600, row_id: 11 },
        { role: 'assistant', text: 'hello', timestamp: 1767225605.5, row_id: 12 },
      ])
    ).toEqual([
      { role: 'user', content: 'hi', timestamp: 1767225600, rowId: 11 },
      { role: 'assistant', content: 'hello', timestamp: 1767225605.5, rowId: 12, toolCount: 0 },
    ]);
  });

  it('omits time and row id when the row has none', () => {
    expect(
      mapTranscriptMessages([{ role: 'user', content: 'hi', timestamp: null, row_id: null }])
    ).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('drops hidden rows, so a Continue instruction never shows as a prompt', () => {
    expect(
      mapTranscriptMessages([
        { role: 'user', text: 'hi', row_id: 1 },
        { role: 'assistant', text: 'half', row_id: 2 },
        { role: 'user', text: 'Continue from where you stopped.', row_id: 3, display_kind: 'hidden' },
        { role: 'assistant', text: 'the rest', row_id: 4 },
      ]).map((m) => m.content)
    ).toEqual(['hi', 'half', 'the rest']);
  });

  it('drops tool rows and empty text', () => {
    expect(
      mapTranscriptMessages([
        { role: 'tool', text: 'ran', row_id: 3 },
        { role: 'assistant', text: '', row_id: 4 },
      ])
    ).toEqual([]);
  });

  it('attaches the files a turn wrote to its reply, not the files it only read', () => {
    expect(
      mapTranscriptMessages([
        { role: 'user', text: 'write it', row_id: 1 },
        { role: 'tool', name: 'read_file', args: { path: '/opt/projects/p/notes.md' } },
        { role: 'tool', name: 'write_file', args: { path: '/opt/projects/p/letter.md' } },
        { role: 'tool', name: 'patch', args: { path: '/opt/projects/p/letter.md' } },
        { role: 'assistant', text: 'Done.', row_id: 5 },
        { role: 'user', text: 'thanks', row_id: 6 },
        { role: 'assistant', text: 'Anytime.', row_id: 7 },
      ])
    ).toEqual([
      { role: 'user', content: 'write it', rowId: 1 },
      {
        role: 'assistant',
        content: 'Done.',
        rowId: 5,
        files: ['/opt/projects/p/letter.md'],
        toolCount: 3,
      },
      { role: 'user', content: 'thanks', rowId: 6 },
      { role: 'assistant', content: 'Anytime.', rowId: 7, toolCount: 0 },
    ]);
  });

  it('drops files from a turn that never got a reply', () => {
    expect(
      mapTranscriptMessages([
        { role: 'user', text: 'try', row_id: 1 },
        { role: 'tool', name: 'write_file', args: { path: '/opt/projects/p/a.md' } },
        { role: 'user', text: 'again', row_id: 2 },
        { role: 'assistant', text: 'ok', row_id: 3 },
      ]).at(-1)
    ).toEqual({ role: 'assistant', content: 'ok', rowId: 3, toolCount: 0 });
  });

  it('counts tools over the whole turn, including calls stored after the reply text', () => {
    const replies = mapTranscriptMessages([
      { role: 'user', text: 'check the folder', row_id: 1 },
      { role: 'assistant', text: 'Let me look.', row_id: 2 },
      { role: 'tool', name: 'search_files', args: { path: '/opt/projects/p' } },
      { role: 'tool', name: 'terminal', args: { command: 'ls' } },
      { role: 'assistant', text: 'Found four files.', row_id: 5 },
      { role: 'user', text: 'create a file', row_id: 6 },
      { role: 'assistant', text: '<action>Write file</action><result>ok</result>', row_id: 7 },
    ]).filter((m) => m.role === 'assistant');
    expect(replies.map((m) => m.toolCount)).toEqual([2, 2, 0]);
  });
});

describe('mapTranscriptMessages · plans proposed', () => {
  const args = { title: 'Newsletter', steps: [{ title: 'Read notes', detail: 'Six files' }] };
  const row = { role: 'tool', name: 'mcp__boundary__propose_plan', args, tool_call_id: 'call_0' };
  const plan = [{ callId: 'call_0', proposal: args }];

  it('puts a plan on the turn’s last reply with its call id, direct or deferred', () => {
    const deferred = {
      ...row,
      name: 'tool_call',
      args: { calls: [{ name: 'mcp__boundary__propose_plan', arguments: args }] },
    };
    for (const call of [row, deferred]) {
      const mapped = mapTranscriptMessages([
        { role: 'user', text: 'plan it' },
        { role: 'assistant', text: 'One moment.' },
        call,
        { role: 'assistant', text: 'The plan is ready.' },
        { role: 'user', text: 'thanks' },
        { role: 'assistant', text: 'Sure.' },
      ]);
      expect(mapped.map((m) => m.plansProposed)).toEqual([undefined, undefined, plan, undefined, undefined]);
    }
  });

  it('puts it on the user turn when no reply text came', () => {
    const mapped = mapTranscriptMessages([{ role: 'user', text: 'plan it' }, row, { role: 'user', text: 'hello?' }]);
    expect(mapped.map((m) => m.plansProposed)).toEqual([plan, undefined]);
  });

  it('skips a row without a call id', () => {
    const mapped = mapTranscriptMessages([{ role: 'user', text: 'plan it' }, { ...row, tool_call_id: null }]);
    expect(mapped[0].plansProposed).toBeUndefined();
  });
});

describe('mapTranscriptMessages · kanban tasks filed', () => {
  it('attaches the tasks a turn filed to its reply, in call order', () => {
    const [, reply] = mapTranscriptMessages([
      { role: 'user', text: 'audit licenses and draft notes', row_id: 1 },
      {
        role: 'tool',
        name: 'kanban_create',
        args: { title: 'Audit dependency licenses', assignee: 'researcher', body: 'all deps' },
      },
      { role: 'tool', name: 'kanban_create', args: { title: ' Draft release notes ', assignee: 'writer' } },
      { role: 'tool', name: 'kanban_show', args: { task_id: 't_1' } },
      { role: 'assistant', text: 'On the board.', row_id: 5 },
    ]);
    expect(reply.tasksFiled).toEqual([
      { title: 'Audit dependency licenses', assignee: 'researcher' },
      { title: 'Draft release notes', assignee: 'writer' },
    ]);
  });

  it('takes each filed task\'s id from the history row\'s result (stack v0.3.19, CR 0005 R3)', () => {
    const [, reply] = mapTranscriptMessages([
      { role: 'user', text: 'file two', row_id: 1 },
      { role: 'tool', name: 'kanban_create', args: { title: 'Same title' }, result: { task_id: 't_0a1b2c3d' } },
      { role: 'tool', name: 'kanban_create', args: { title: 'Same title' }, result: { task_id: 't_4e5f6a7b' } },
      // A refused call has no result; it still matches by title, as before.
      { role: 'tool', name: 'kanban_create', args: { title: 'No id' } },
      { role: 'assistant', text: 'Filed.', row_id: 5 },
    ]);
    expect(reply.tasksFiled).toEqual([
      { title: 'Same title', assignee: null, taskId: 't_0a1b2c3d' },
      { title: 'Same title', assignee: null, taskId: 't_4e5f6a7b' },
      { title: 'No id', assignee: null },
    ]);
  });

  it('keeps tasks filed after the reply text on that reply, and none on the next turn', () => {
    const replies = mapTranscriptMessages([
      { role: 'user', text: 'file it', row_id: 1 },
      { role: 'assistant', text: 'Filing it now.', row_id: 2 },
      { role: 'tool', name: 'kanban_create', args: { title: 'Bump Electron', assignee: 'coder' } },
      { role: 'user', text: 'thanks', row_id: 4 },
      { role: 'assistant', text: 'Anytime.', row_id: 5 },
    ]).filter((m) => m.role === 'assistant');
    expect(replies.map((m) => m.tasksFiled)).toEqual([
      [{ title: 'Bump Electron', assignee: 'coder' }],
      undefined,
    ]);
  });
});
