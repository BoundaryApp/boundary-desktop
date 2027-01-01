/**
 * Stack contract: what the coding progress panel reads from OpenCode 2.x. Read-only, and no
 * session is read: the stream is followed for no session, and shapes come from OpenCode's own
 * `/openapi.json`. Following a real task needs a model call, so that is a manual check.
 */
import { describe, expect, it } from 'vitest';
import { openCodeClient } from '../coding/openCodeClient';
import { OpenCodeEventStream } from '../coding/openCodeEvents';
import { probeStack, skipNote } from './stackHarness';

const probe = await probeStack();
const spec = probe.ok ? await openCodeSpec() : null;
const note = probe.ok && !spec ? ' (skipped: OpenCode 2.x is not running)' : skipNote(probe);

interface Spec {
  paths: Record<string, { get?: { parameters?: { name: string }[] } }>;
  components: { schemas: Record<string, { properties?: { data?: { properties?: Record<string, unknown> } } }> };
}

async function openCodeSpec(): Promise<Spec | null> {
  const client = await openCodeClient();
  // 1.x answers this path with a page, which isn't JSON.
  return (await client.getJson('/openapi.json').catch((): null => null)) as Spec | null;
}

/** The fields openCodeTaskState.ts reads from each event's `data`. */
const FIELDS: Record<string, string[]> = {
  'session.created': ['sessionID', 'parentID'],
  'session.text.delta': ['sessionID', 'assistantMessageID', 'ordinal', 'delta'],
  'session.text.ended': ['sessionID', 'assistantMessageID', 'ordinal', 'text'],
  'session.tool.input.started': ['sessionID', 'id', 'name'],
  'session.tool.called': ['sessionID', 'id', 'input'],
  'session.tool.success': ['sessionID', 'id'],
  'session.tool.failed': ['sessionID', 'id'],
  'session.retry.scheduled': ['sessionID', 'error'],
  'permission.asked': ['sessionID', 'id'],
  'permission.replied': ['sessionID', 'requestID'],
  'form.created': ['form'],
  'form.replied': ['sessionID', 'id'],
  'form.cancelled': ['sessionID', 'id'],
};

describe.skipIf(!spec)(`OpenCode's event stream${note}`, () => {
  it('accepts every event type asked for and says it is connected', async () => {
    const answer = await new Promise<string>((resolve) => {
      const leave = new OpenCodeEventStream().follow({
        sessionIds: () => [],
        onEvent: () => undefined,
        onConnected: () => {
          resolve('connected');
          setImmediate(() => leave());
        },
        onUnavailable: resolve,
      });
    });
    expect(answer).toBe('connected');
  });

  it.each(Object.entries(FIELDS))('%s still has the fields read from it', (type, fields) => {
    const data = spec!.components.schemas[type]?.properties?.data?.properties ?? {};
    expect(Object.keys(data)).toEqual(expect.arrayContaining(fields));
  });

  it('lists sessions by parent, and a session’s messages, permission requests and forms', () => {
    const parameters = (path: string) => (spec!.paths[path]?.get?.parameters ?? []).map((p) => p.name);
    expect(parameters('/api/session')).toEqual(expect.arrayContaining(['parentID', 'order', 'limit']));
    expect(parameters('/api/session/{sessionID}/message')).toEqual(expect.arrayContaining(['order', 'limit']));
    expect(parameters('/api/session/{sessionID}/permission')).toEqual(['sessionID']);
    expect(parameters('/api/session/{sessionID}/form')).toEqual(['sessionID']);
  });
});
