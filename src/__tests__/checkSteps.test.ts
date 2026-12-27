import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { typeCheckSteps } from '../../scripts/check-steps.mjs';

const packageScripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts as Record<string, string>;

/** Each config needs its own build info file, or the steps, which run at once, overwrite each other's. */
const incremental = (name: string) => ['--incremental', '--tsBuildInfoFile', `node_modules/.cache/check-tsc/${name}.tsbuildinfo`];

describe('typeCheckSteps', () => {
  it('runs exactly what package.json type-check runs, so land checks every tsconfig CI does', () => {
    const steps = typeCheckSteps(packageScripts['type-check']);
    expect(steps.map((step) => step.cmd.slice(1, 4).join(' ')).join(' && ')).toBe(packageScripts['type-check']);
  });

  it('is the only place check.mjs gets its tsc steps from', () => {
    const check = readFileSync('scripts/check.mjs', 'utf8');
    expect(check).toContain("typeCheckSteps(scripts['type-check'])");
    expect(check).not.toMatch(/'tsc',\s*'-p'/);
  });

  it('is what Test Build runs', () => {
    expect(readFileSync('.github/workflows/test-build.yml', 'utf8')).toContain('run: bun run type-check');
  });

  it('names each step after its tsconfig and picks up a new one', () => {
    expect(typeCheckSteps('tsc -p a.json && tsc -p pkg/b/tsconfig.json')).toEqual([
      { name: 'tsc (a.json)', cmd: ['bunx', 'tsc', '-p', 'a.json', ...incremental('a.json')] },
      { name: 'tsc (pkg/b/tsconfig.json)', cmd: ['bunx', 'tsc', '-p', 'pkg/b/tsconfig.json', ...incremental('pkg-b-tsconfig.json')] },
    ]);
  });

  it('refuses a part it cannot run as a step instead of dropping it', () => {
    expect(() => typeCheckSteps('tsc -p a.json && vue-tsc --noEmit')).toThrow(/vue-tsc --noEmit/);
  });
});
