import { describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENT_FALLBACK,
  builtinAgent,
  builtinAgentName,
  clashesWithBuiltinAgent,
  nameOfAgent,
} from '../hermesAgentIdentity';
import type { AgentProfile } from '../types/hermesAgentTypes';

const atlas: AgentProfile = { ...BUILTIN_AGENT_FALLBACK, displayName: 'Atlas', handle: 'Atlas' };
const ana: AgentProfile = {
  slug: 'ana',
  displayName: 'Ana',
  handle: 'Ana',
  role: 'Researcher',
  builtIn: false,
  createdAt: '2026-09-22T00:00:00.000Z',
};

describe('hermesAgentIdentity', () => {
  it('falls back to Hermes before agents load', () => {
    expect(builtinAgent(undefined)).toBe(BUILTIN_AGENT_FALLBACK);
    expect(builtinAgentName([])).toBe('Hermes');
    expect(BUILTIN_AGENT_FALLBACK.slug).toBe('assistant');
  });

  it('reads the stored built-in record when it exists', () => {
    expect(builtinAgentName([ana, atlas])).toBe('Atlas');
  });

  it('matches names and handles case-insensitively, ignoring a leading @', () => {
    expect(clashesWithBuiltinAgent('hermes')).toBe(true);
    expect(clashesWithBuiltinAgent(' @HERMES ')).toBe(true);
    expect(clashesWithBuiltinAgent('Hermes Jr')).toBe(false);
    expect(clashesWithBuiltinAgent('')).toBe(false);
    expect(clashesWithBuiltinAgent('Atlas', [atlas])).toBe(true);
    expect(clashesWithBuiltinAgent('Hermes', [atlas])).toBe(false);
  });
});

describe('nameOfAgent', () => {
  const ana: AgentProfile = { ...BUILTIN_AGENT_FALLBACK, slug: 'ana-2', displayName: 'Ana', handle: 'Ana', builtIn: false };
  const deleted = [{ slug: 'ana', displayName: 'Ana', handle: 'Ana', deletedAt: 'd' }];

  it('says which Ana was deleted, and knows nobody else', () => {
    expect(nameOfAgent('ana', [ana], deleted)).toBe('Ana (deleted)');
    expect(nameOfAgent('ana-2', [ana], deleted)).toBe('Ana');
    expect(nameOfAgent('zed', [ana], deleted)).toBeNull();
  });
});
