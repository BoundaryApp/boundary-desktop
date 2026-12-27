import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localStackFiles } from '../../../stackHost/localStackHost';
import { createFakeStackFiles } from '../../../stackHost/fakeStackFiles';
import {
  excerptSoul,
  hasLegacyAppSections,
  migrateAgentSouls,
  readSoulFile,
  resolveSoulFilePath,
  rewriteSoulIdentity,
  soulForRole,
  stripLegacyAppSections,
} from '../agentSoul';
import { LEGACY_SOUL_TAILS } from '../legacySoulTails';

const persistDebugLog = vi.hoisted(() => vi.fn());
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog }));

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('agentSoul', () => {
  it('excerpts the first prose paragraph after the title', () => {
    const soul = [
      '# UI/UX Designer',
      '',
      'Prefers concise visual critique. Asks before rewriting a whole deck.',
      '',
      '## Memory',
      '- Private: your memories/',
    ].join('\n');
    expect(excerptSoul(soul)).toBe(
      'Prefers concise visual critique. Asks before rewriting a whole deck.'
    );
  });

  it('caps a long paragraph and resolves the host file', async () => {
    const long = `Lead ${'word '.repeat(80)}end`;
    const excerpt = excerptSoul(`# Name\n\n${long}`);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(281);

    const stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-soul-'));
    temps.push(stackRoot);
    const root = path.join(stackRoot, 'data');
    const file = resolveSoulFilePath(root, 'designer');
    expect(file).toBe(path.join(root, 'hermes', 'profiles', 'designer', 'SOUL.md'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# Designer\n\nVoice lives here.\n');
    const files = localStackFiles({ stackRoot, userContentRoot: () => root });
    expect(await readSoulFile(files, 'designer')).toContain('Voice lives here');
    expect(await readSoulFile(files, 'nobody')).toBeNull();
  });

  it("finds the built-in agent's soul in the default profile's home", async () => {
    const stackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-soul-'));
    temps.push(stackRoot);
    const root = path.join(stackRoot, 'data');
    const file = resolveSoulFilePath(root, 'assistant');
    expect(file).toBe(path.join(root, 'hermes', 'SOUL.md'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# Marlow\n\nKeeps the house.\n');
    const files = localStackFiles({ stackRoot, userContentRoot: () => root });
    expect(await readSoulFile(files, 'assistant')).toContain('Keeps the house');
  });
});

describe('rewriteSoulIdentity (ADR 0010 §4)', () => {
  const from = { displayName: 'Ana', role: 'Find vendors.' };
  const to = { displayName: 'Ana Pricing', role: 'Compare vendor pricing.' };

  it('swaps the title and the role and keeps everything else', () => {
    const soul = '# Ana\n\nFind vendors.\n\n## Memory\n- Private.\n\nMy own note.\n';
    expect(rewriteSoulIdentity(soul, from, to)).toBe(
      '# Ana Pricing\n\nCompare vendor pricing.\n\n## Memory\n- Private.\n\nMy own note.\n'
    );
  });

  it('rewrites a soul that ends with the role', () => {
    expect(rewriteSoulIdentity('# Ana\n\nFind vendors.', from, to)).toBe(
      '# Ana Pricing\n\nCompare vendor pricing.'
    );
  });

  it('leaves a soul alone once its title or role was edited by hand', () => {
    expect(rewriteSoulIdentity('# Ana the Great\n\nFind vendors.\n', from, to)).toBeNull();
    expect(rewriteSoulIdentity('# Ana\n\nFind vendors. Then haggle.\n', from, to)).toBeNull();
    expect(rewriteSoulIdentity('# Ana\n\nSomething else.\n', from, to)).toBeNull();
  });
});

describe('plain souls and the old app sections (ADR 0075 §3, §8)', () => {
  const plain = '# Scout\n\nFinds things.\n';

  it('new soul is heading and role only', () => {
    expect(soulForRole('Scout', 'Finds things.')).toBe(plain);
    expect(soulForRole('Scout', '  Finds things.  ')).toBe(plain);
  });

  it('has one tail for each shape soulForRole has produced', () => {
    expect(LEGACY_SOUL_TAILS).toHaveLength(6);
  });

  it.each(LEGACY_SOUL_TAILS.map((t, i) => [i, t] as const))('strips legacy tail %i', (_i, tail) => {
    const soul = `# Scout\n\nFinds things.\n\n${tail('Boundary')}`;
    expect(stripLegacyAppSections(soul, 'Boundary')).toBe(plain);
  });

  it('strips a tail written with another app name', () => {
    const soul = `# Scout\n\nFinds things.\n\n${LEGACY_SOUL_TAILS[0]('Boundary Beta')}`;
    expect(stripLegacyAppSections(soul, 'Boundary Beta')).toBe(plain);
    expect(stripLegacyAppSections(soul, 'Boundary')).toBeNull();
  });

  it('strips legacy sections from a CRLF soul', () => {
    const soul = `# Scout\n\nFinds things.\n\n${LEGACY_SOUL_TAILS[0]('Boundary')}\n`.replace(/\n/g, '\r\n');
    expect(stripLegacyAppSections(soul, 'Boundary')).toBe(plain);
  });

  it('leaves an edited tail alone', () => {
    const soul = `# Scout\n\nFinds things.\n\n${LEGACY_SOUL_TAILS[0]('Boundary').replace('Private:', 'Mine:')}`;
    expect(stripLegacyAppSections(soul, 'Boundary')).toBeNull();
    expect(stripLegacyAppSections(plain, 'Boundary')).toBeNull();
  });

  it('keeps what the person wrote between the role and the tail', () => {
    const soul = `# Scout\n\nFinds things.\n\nLikes maps.\n\n${LEGACY_SOUL_TAILS[1]('Boundary')}`;
    expect(stripLegacyAppSections(soul, 'Boundary')).toBe('# Scout\n\nFinds things.\n\nLikes maps.\n');
  });

  it('hasLegacyAppSections spots old rules loosely', () => {
    expect(hasLegacyAppSections(`${plain}\n## Memory\n- x\n\nRoom posts without @ are for later.`)).toBe(true);
    expect(hasLegacyAppSections(plain)).toBe(false);
  });

  it('rewriteSoulIdentity still renames a plain soul and an old-shape soul', () => {
    const from = { displayName: 'Scout', role: 'Finds things.' };
    const to = { displayName: 'Ranger', role: 'Finds more.' };
    expect(rewriteSoulIdentity(plain, from, to)).toBe('# Ranger\n\nFinds more.\n');
    const old = `# Scout\n\nFinds things.\n\n${LEGACY_SOUL_TAILS[0]('Boundary')}`;
    expect(rewriteSoulIdentity(old, from, to)).toBe(`# Ranger\n\nFinds more.\n\n${LEGACY_SOUL_TAILS[0]('Boundary')}`);
  });

  it('migrateAgentSouls rewrites matching souls once and skips the built-in', async () => {
    const old = `# Scout\n\nFinds things.\n\n${LEGACY_SOUL_TAILS[2]('Boundary')}`;
    const builtin = `# Marlow\n\nKeeps the house.\n\n${LEGACY_SOUL_TAILS[0]('Boundary')}`;
    const files = createFakeStackFiles({
      'data:hermes/profiles/scout/SOUL.md': old,
      'data:hermes/profiles/mine/SOUL.md': '# Mine\n\nMy own words.\n',
      'data:hermes/SOUL.md': builtin,
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    persistDebugLog.mockClear();
    expect(await migrateAgentSouls(files, ['scout', 'mine', 'gone', 'assistant'], 'Boundary')).toEqual(['scout']);
    expect(persistDebugLog.mock.calls).toEqual([['agent-soul', 'app sections removed', { slug: 'scout' }]]);
    expect(await files.readText('data', 'hermes/profiles/scout/SOUL.md')).toBe(plain);
    expect(await files.readText('data', 'hermes/profiles/mine/SOUL.md')).toBe('# Mine\n\nMy own words.\n');
    expect(await files.readText('data', 'hermes/SOUL.md')).toBe(builtin);
    expect(await migrateAgentSouls(files, ['scout', 'mine'], 'Boundary')).toEqual([]);
  });
});
