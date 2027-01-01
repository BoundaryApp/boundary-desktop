/**
 * Stack contract: stopping a coding task ends its session, its subagents and its commands, and
 * nothing else in the same folder. Runs only under `bun run test:stack`.
 *
 * Throwaway containers on the live `opencode` and `opencode-mcp` images, with no network. The
 * tasks are started by the stack's own `opencode-mcp` code, and a stand-in model asks for commands
 * that would run for minutes. The live containers are only listed.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pollUntil } from '../../../pollUntil';
import { activeSessionIds } from '../coding/codingAgentBusy';
import { openCodeClient, type OpenCodeClient } from '../coding/openCodeClient';
import { stopOpenCodeTask } from '../coding/openCodeTaskStop';
import { probeStack, skipNote } from './stackHarness';

const log = vi.hoisted(() => vi.fn());
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: log }));

const run = promisify(execFile);
const probe = await probeStack();
const docker = probe.ok ? probe.target.docker : 'docker';
const images = probe.ok ? await liveImages(probe.target.root) : null;
const note = probe.ok && !images ? ' (skipped: opencode is not running)' : skipNote(probe);
const PASSWORD = 'stack-test';

async function liveImages(root: string): Promise<{ opencode: string; mcp: string } | null> {
  const image = async (service: string): Promise<string> => {
    const { stdout } = await run(docker, [
      'ps',
      '--filter', `label=com.docker.compose.service=${service}`,
      '--filter', `label=com.docker.compose.project.working_dir=${root}`,
      '--format', '{{.Image}}',
    ]);
    return stdout.split('\n')[0].trim();
  };
  const [opencode, mcp] = await Promise.all([image('opencode'), image('opencode-mcp')]);
  return opencode && mcp ? { opencode, mcp } : null;
}

/** Each task's prompt names the command it runs: `sleep` with a length of its own. */
const SLEEPS = { command: 9001, background: 9002, subagent: 9003, early: 9004, lost: 9005, bystander: 9006 } as const;
type Task = keyof typeof SLEEPS;

const MODEL = `
import json, re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
class Model(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        last = body['messages'][-1]
        text = json.dumps(last.get('content'))
        found = re.search(r'\\[\\[(\\w+) (\\d+)\\]\\]', text) if body.get('tools') and last['role'] == 'user' else None
        delta, end = {'role': 'assistant', 'content': 'ok'}, 'stop'
        if found:
            kind, seconds = found.groups()
            name, args = 'shell', {'command': 'sleep ' + seconds, 'timeout': 600000}
            if kind == 'background': args['background'] = True
            if kind == 'subagent': name, args = 'subagent', {'agent': 'general', 'description': 'wait', 'prompt': '[[command ' + seconds + ']]'}
            delta, end = {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': 'call_1', 'type': 'function', 'function': {'name': name, 'arguments': json.dumps(args)}}]}, 'tool_calls'
        self.send_response(200); self.send_header('content-type', 'text/event-stream'); self.end_headers()
        for d, f in ((delta, None), ({}, end)):
            self.wfile.write(('data: ' + json.dumps({'id': 'x', 'object': 'chat.completion.chunk', 'created': 1, 'model': 'm', 'choices': [{'index': 0, 'delta': d, 'finish_reason': f}]}) + '\\n\\n').encode())
        self.wfile.write(b'data: [DONE]\\n\\n')
ThreadingHTTPServer(('127.0.0.1', 1234), Model).serve_forever()
`;

/** `opencode-mcp`'s own tools, one call per line of input. */
const TOOLS = `
import json, sys
sys.path.insert(0, '/app')
import server
for line in sys.stdin:
    name, args = json.loads(line)
    tool = getattr(server, name)
    print('ANSWER ' + json.dumps(getattr(tool, 'fn', tool)(**args)), flush=True)
`;

const HTTP = `
import sys, urllib.request, urllib.error
method, url, auth = sys.argv[1:]
try:
    r = urllib.request.urlopen(urllib.request.Request(url, method=method, headers={'Authorization': auth}), timeout=10)
except urllib.error.HTTPError as e:
    r = e
print(r.status); print(r.read().decode())
`;

describe.skipIf(!images)(`Stopping a coding task${note}`, () => {
  const id = randomBytes(4).toString('hex');
  const opencode = `boundary-test-stop-opencode-${id}`;
  const helper = `boundary-test-stop-helper-${id}`;
  let folder: string;
  let tools: ChildProcessWithoutNullStreams;
  let answers: AsyncIterator<string>;
  let client: OpenCodeClient;

  async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    tools.stdin.write(`${JSON.stringify([name, args])}\n`);
    for (;;) {
      const { value, done } = await answers.next();
      if (done) throw new Error('opencode-mcp’s code ended');
      if (value.startsWith('ANSWER ')) return JSON.parse(value.slice(7)) as Record<string, unknown>;
    }
  }
  const promptOf = (task: Task) => `[[${task === 'background' || task === 'subagent' ? task : 'command'} ${SLEEPS[task]}]]`;
  const start = async (task: Task) =>
    String((await callTool('coding_start_task', { directory: '/tmp', prompt: promptOf(task) })).task_id);

  /** The tasks whose command runs in the OpenCode container. */
  async function commandsRunning(): Promise<Task[]> {
    const { stdout } = await run(docker, ['exec', opencode, 'sh', '-c', 'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null; echo; done']);
    const lines = stdout.split('\n').map((line) => line.trim());
    return (Object.keys(SLEEPS) as Task[]).filter((task) => lines.includes(`sleep ${SLEEPS[task]}`));
  }
  const waitFor = (check: () => Promise<boolean>) => pollUntil({ check, timeoutMs: 40_000, intervalMs: 500 });

  beforeAll(async () => {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-stop-')));
    fs.writeFileSync(path.join(folder, 'model.py'), MODEL);
    fs.writeFileSync(
      path.join(folder, 'opencode.json'),
      JSON.stringify({
        model: 'local/m',
        permission: { '*': 'allow' },
        provider: { local: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'http://127.0.0.1:1234/v1' }, models: { m: { name: 'm' } } } },
      })
    );
    const env = [
      'OPENCODE_CONFIG=/etc/opencode/opencode.json', `OPENCODE_SERVER_PASSWORD=${PASSWORD}`, 'OPENCODE_DISABLE_AUTOUPDATE=1',
      'OPENCODE_CONFIG_CONTENT={"enabled_providers":["local"]}', 'OPENCODE_UID=1000', 'OPENCODE_GID=1000',
    ];
    await run(docker, [
      'run', '-d', '--rm', '--init', '--name', opencode, '--network', 'none', ...env.flatMap((line) => ['-e', line]),
      '-v', `${path.join(folder, 'opencode.json')}:/etc/opencode/opencode.json:ro`,
      images!.opencode, 'serve', '--hostname', '127.0.0.1', '--port', '4096',
    ]);
    await run(docker, [
      'run', '-d', '--rm', '--init', '--name', helper, '--network', `container:${opencode}`,
      '-e', 'OPENCODE_BASE_URL=http://127.0.0.1:4096', '-e', `OPENCODE_SERVER_PASSWORD=${PASSWORD}`, '-e', 'CODING_EXTRA_ROOTS=/tmp',
      '-v', `${path.join(folder, 'model.py')}:/model.py:ro`, '--entrypoint', 'python3', images!.mcp, '/model.py',
    ]);
    tools = spawn(docker, ['exec', '-i', helper, 'python3', '-c', TOOLS]);
    answers = createInterface({ input: tools.stdout })[Symbol.asyncIterator]();
    client = await openCodeClient({
      port: 4096,
      password: PASSWORD,
      timeoutMs: 15_000,
      // The container has no network, so requests are made from inside it.
      fetchFn: async (url, init) => {
        const { pathname, search } = new URL(url);
        const auth = (init?.headers as { Authorization: string }).Authorization;
        const { stdout } = await run(docker, ['exec', helper, 'python3', '-c', HTTP, init?.method ?? 'GET', `http://127.0.0.1:4096${pathname}${search}`, auth]);
        const at = stdout.indexOf('\n');
        const status = Number(stdout.slice(0, at));
        return new Response(status === 204 ? null : stdout.slice(at + 1), { status });
      },
    });
    await waitFor(async () => activeSessionIds(await client.getJson('/api/session/active').catch((): null => null)) !== null);
  }, 60_000);

  afterAll(async () => {
    tools?.kill();
    await run(docker, ['rm', '-f', helper, opencode]).catch((): void => undefined);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('ends the task’s command, subagent and background command, and leaves another task in the folder', async () => {
    const connect = async () => client;
    const tasks: Partial<Record<Task, string>> = {};
    for (const task of ['bystander', 'command', 'background', 'subagent'] as const) tasks[task] = await start(task);
    await waitFor(async () => (await commandsRunning()).length === 4);

    const since = Date.now();
    const lost = await start('lost');
    tasks.early = await start('early');
    await Promise.all([
      ...(['command', 'background', 'subagent', 'early'] as const).map((task) => stopOpenCodeTask({ taskId: tasks[task]!, sessionId: null }, { client: connect })),
      stopOpenCodeTask({ prompt: promptOf('lost'), since, continues: null }, { client: connect }),
    ]);

    expect(log.mock.calls.map(([, , data]) => (data as { outcome: string }).outcome)).toEqual(Array(5).fill('stopped'));
    expect(await commandsRunning()).toEqual(['bystander']);
    expect(activeSessionIds(await client.getJson('/api/session/active'))).toHaveLength(1);
    // `opencode-mcp` sees the stop too, so the agent isn't told the task still runs.
    for (const taskId of [tasks.command!, tasks.early, lost]) {
      expect(await callTool('coding_wait_for_task', { task_id: taskId, timeout_sec: 15 })).toMatchObject({ status: 'completed', outcome: 'interrupted' });
    }
    expect(await callTool('coding_get_task_status', { task_id: tasks.bystander })).toMatchObject({ status: 'running' });
  }, 110_000);
});
