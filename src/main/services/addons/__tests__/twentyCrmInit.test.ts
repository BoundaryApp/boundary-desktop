import { describe, expect, it, vi } from 'vitest';
import type { TwentyWorkspace } from '../../../../shared/types/addons';
import type { RunScriptOptions } from '../../stackHost/types';

vi.mock('../../assistant/AssistantStackService', () => ({
  getAssistantStackAccess: vi.fn(),
  reloadHermesForAddons: vi.fn(),
}));
vi.mock('../../assistant/resolveAssistantRoot', () => ({ tryResolveAssistantRoot: () => ({ root: null as string | null }) }));

import { rekeyLocalTwenty, type TwentyRekeyDeps } from '../twentyCrmInit';

const workspace = (slug: string, local: boolean): TwentyWorkspace => ({
  slug,
  local,
  url: local ? 'http://twenty-server:3000' : 'https://crm.example.com',
  workspaceUrl: '',
  access: 'write',
  skippedReason: null,
  hasReadKey: true,
  hasWriteKey: true,
});

// The lines crm.sh v0.3.18 prints on fd 3 with --json (cmd_init, fail_with and to_phases).
const PHASE = '{"phase":"setup","status":"done","message":"main: keys: done"}';
const DONE = (slug: string) => `{"phase":"done","account":"${slug}","mcp":["crm-${slug}"]}`;
const LOCAL_OFF = '{"phase":"done","message":"local instance off","mcp":[]}';
const UNREACHABLE =
  '{"phase":"error","error":"server_unreachable","message":"twenty-server is not running — ./scripts/setup.sh --crm (or TWENTY_LOCAL_ENABLED=1), then make up"}';

/** A stack host whose `crm.sh` prints `lines(args)` on stdout and exits with `code`. */
function fakeScript(lines: (args: string[]) => string[], code = 0) {
  return vi.fn(async (_script: string, args: string[], options: RunScriptOptions) => {
    for (const line of lines(args)) options.onStdout(line);
    return code;
  });
}

function deps(over: Partial<TwentyRekeyDeps> = {}): TwentyRekeyDeps & { log: ReturnType<typeof vi.fn> } {
  return {
    root: () => '/stacks/test',
    listWorkspaces: async () => [workspace('main', true), workspace('work', false)],
    scriptEnv: async () => ({ COMPOSE_PROJECT_NAME: 'boundary', COMPOSE_PROFILES: 'crm' }),
    runScript: fakeScript((args) => [PHASE, DONE(args[2])]),
    reloadHermes: vi.fn(async () => ({ success: true })),
    log: vi.fn(),
    ...over,
  } as TwentyRekeyDeps & { log: ReturnType<typeof vi.fn> };
}

describe('rekeyLocalTwenty', () => {
  it('rotates each local workspace with the crm profile env, then reloads Hermes', async () => {
    const runScript = fakeScript((args) => [PHASE, DONE(args[2])]);
    const d = deps({
      runScript,
      listWorkspaces: async () => [workspace('main', true), workspace('second', true), workspace('work', false)],
    });
    await expect(rekeyLocalTwenty(d)).resolves.toEqual({ ok: true, slugs: ['main', 'second'] });
    expect(runScript.mock.calls.map(([script, args]) => [script, args])).toEqual([
      ['scripts/crm.sh', ['init', '--slug', 'main', '--rotate', '--json']],
      ['scripts/crm.sh', ['init', '--slug', 'second', '--rotate', '--json']],
    ]);
    expect(runScript.mock.calls[0][2].env).toMatchObject({ COMPOSE_PROJECT_NAME: 'boundary', COMPOSE_PROFILES: 'crm' });
    expect(d.reloadHermes).toHaveBeenCalledOnce();
  });

  it('reports the script’s error and leaves Hermes alone when crm.sh fails', async () => {
    const d = deps({ runScript: fakeScript(() => [UNREACHABLE], 1) });
    const result = await rekeyLocalTwenty(d);
    expect(result).toEqual({ ok: false, reason: 'failed', message: expect.stringMatching(/^twenty-server is not running/) });
    expect(d.reloadHermes).not.toHaveBeenCalled();
    expect(d.log).toHaveBeenCalledWith('twenty rekey failed', expect.objectContaining({ slug: 'main', error: 'server_unreachable' }));
  });

  it('reports the exit when crm.sh ends without a done or error line', async () => {
    const d = deps({
      runScript: vi.fn(async (_script: string, _args: string[], options: RunScriptOptions) => {
        options.onStderr('bash: scripts/crm.sh: No such file or directory');
        return 127;
      }),
    });
    await expect(rekeyLocalTwenty(d)).resolves.toEqual({
      ok: false,
      reason: 'failed',
      message: 'crm.sh init exited with code 127: bash: scripts/crm.sh: No such file or directory',
    });
    expect(d.reloadHermes).not.toHaveBeenCalled();
  });

  it('runs nothing when this Mac has no Twenty workspace of its own', async () => {
    const runScript = fakeScript(() => []);
    const d = deps({ runScript, listWorkspaces: async () => [workspace('work', false)] });
    await expect(rekeyLocalTwenty(d)).resolves.toMatchObject({ ok: false, reason: 'no-twenty' });
    expect(runScript).not.toHaveBeenCalled();
    expect(d.reloadHermes).not.toHaveBeenCalled();
  });

  it('runs nothing when no stack folder resolves', async () => {
    const runScript = fakeScript(() => []);
    await expect(rekeyLocalTwenty(deps({ runScript, root: () => null }))).resolves.toMatchObject({ reason: 'no-twenty' });
    expect(runScript).not.toHaveBeenCalled();
  });

  it('asks for Twenty to be turned on when crm.sh says the local instance is off', async () => {
    const d = deps({ runScript: fakeScript(() => [LOCAL_OFF]) });
    await expect(rekeyLocalTwenty(d)).resolves.toMatchObject({ ok: false, reason: 'twenty-off' });
    expect(d.reloadHermes).not.toHaveBeenCalled();
  });

  it('says the keys changed when the Hermes reload fails', async () => {
    const d = deps({ reloadHermes: vi.fn(async () => ({ success: false, error: 'hermes did not become healthy' })) });
    await expect(rekeyLocalTwenty(d)).resolves.toEqual({
      ok: false,
      reason: 'reload-failed',
      message: expect.stringContaining('hermes did not become healthy'),
    });
  });
});
