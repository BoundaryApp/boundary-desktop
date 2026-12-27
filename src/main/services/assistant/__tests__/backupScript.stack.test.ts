/**
 * Stack contract: the pinned release's `scripts/backup.sh create` and `restore`, run through
 * Boundary's script runner the way a whole-stack backup of kept add-on data runs them. Runs only
 * under `bun run test:stack`, and needs the stack checkout (BOUNDARY_ASSISTANT_ROOT, else the
 * sibling `../assistant`) with the pinned tag. It needs no running stack: the tag's tree is
 * extracted to a temp folder, `docker` is a stub, and `BACKUP_TAR=host` uses the host's tar.
 * Named volumes aren't covered: the stub lists `ollama_data` only, which the backup skips.
 *
 * `HOME` is the temp folder, so every `~` default of a bind mount resolves inside it, and the
 * first case checks with `--plan` that no part would be read from outside it.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import { runLocalScript } from '../../stackHost/localScript';
import { defaultStackRoot } from './stackHarness';

const checkout = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();

function hasTag(): boolean {
  if (!checkout) return false;
  try {
    execFileSync('git', ['-C', checkout, 'rev-parse', '--verify', '--quiet', `${SOVEREIGN_AGENT_STACK_VERSION}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// `compose ps` lists running services only when STUB_RUNNING is set.
const STUB_DOCKER = `#!/bin/bash
if [[ "$1" == compose && "$*" == *"config --volumes"* ]]; then echo ollama_data; exit 0; fi
if [[ "$1" == compose && "$2" == ps ]]; then [[ -n "\${STUB_RUNNING:-}" ]] && echo hermes; exit 0; fi
if [[ "$1" == volume && "$2" == ls ]]; then exit 0; fi
echo "unexpected docker $*" >&2
exit 1
`;

type Line = Record<string, unknown>;

describe.skipIf(!hasTag())(`backup.sh at ${SOVEREIGN_AGENT_STACK_VERSION} through Boundary's runner`, () => {
  let dir: string;
  let tree: string;
  let dest: string;

  const run = async (args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; lines: Line[] }> => {
    const out: string[] = [];
    const code = await runLocalScript(tree, 'scripts/backup.sh', args, {
      env: {
        ...process.env,
        HOME: dir,
        PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
        // What StackCommands.scriptEnv sets for Boundary's own install.
        COMPOSE_PROJECT_NAME: 'boundary-backup-test',
        BACKUP_TAR: 'host',
        ...extraEnv,
      },
      timeoutMs: 120_000,
      timeoutLine: 'backup.sh timed out',
      onStdout: (line) => out.push(line),
      onStderr: () => undefined,
    });
    const lines = out.flatMap((l) => {
      try {
        return [JSON.parse(l) as Line];
      } catch {
        return [];
      }
    });
    return { code, lines };
  };

  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stack-backup-')));
    tree = path.join(dir, 'tree');
    dest = path.join(dir, 'test-run-backups');
    fs.mkdirSync(tree);
    fs.mkdirSync(path.join(dir, 'bin'));
    execFileSync('bash', ['-c', `git -C "$1" archive "$2" | tar -x -C "$3"`, 'archive', checkout!, SOVEREIGN_AGENT_STACK_VERSION, tree]);
    fs.writeFileSync(path.join(dir, 'bin', 'docker'), STUB_DOCKER, { mode: 0o755 });
    fs.copyFileSync(path.join(tree, '.env.example'), path.join(tree, '.env'));
    fs.mkdirSync(path.join(tree, 'data', 'twenty'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'data', 'twenty', 'marker'), 'before');
  }, 60_000);

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads nothing from outside the temp folder', async () => {
    const { code, lines } = await run(['create', '--dest', dest, '--json', '--plan', '--skip-volume', 'ollama_data']);
    expect(code).toBe(0);
    const sources = lines.filter((l) => l.phase === 'part').map((l) => String(l.source));
    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources) expect(source.startsWith(`${dir}/`)).toBe(true);
  });

  it('refuses while a service runs', async () => {
    const { code, lines } = await run(['create', '--dest', dest, '--json', '--skip-volume', 'ollama_data'], { STUB_RUNNING: '1' });
    expect(code).toBe(4);
    expect(lines.at(-1)).toMatchObject({ phase: 'error', error: 'stack_running' });
  });

  it('creates a backup whose done line names its folder and size, and restore puts data back and reports what it set aside', async () => {
    const created = await run(['create', '--dest', dest, '--json', '--skip-volume', 'ollama_data']);
    expect(created.code).toBe(0);
    const done = created.lines.at(-1)!;
    expect(done).toMatchObject({ phase: 'done', skipped: ['ollama_data'] });
    expect(path.dirname(String(done.path))).toBe(dest);
    expect(typeof done.bytes).toBe('number');

    fs.writeFileSync(path.join(tree, 'data', 'twenty', 'marker'), 'after');
    fs.appendFileSync(path.join(tree, '.env'), 'ADDED_DURING_RUN=1\n');

    const restored = await run(['restore', '--from', String(done.path), '--json']);
    expect(restored.code).toBe(0);
    expect(restored.lines.at(-1)).toMatchObject({ phase: 'done', from: done.path });
    expect(fs.readFileSync(path.join(tree, 'data', 'twenty', 'marker'), 'utf8')).toBe('before');

    const aside = restored.lines.find((l) => l.phase === 'setup' && l.step === 'data' && l.status === 'done')?.aside;
    expect(String(aside)).toMatch(new RegExp(`^${tree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/data\\.pre-restore-\\d{8}T\\d{6}Z(-\\d+)?$`));
    expect(fs.readFileSync(path.join(String(aside), 'twenty', 'marker'), 'utf8')).toBe('after');
    // The stack folder isn't restored, so .env keeps what the run wrote.
    expect(fs.readFileSync(path.join(tree, '.env'), 'utf8')).toContain('ADDED_DURING_RUN=1');
  });
});
