import { describe, expect, it } from 'vitest';
import { BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesAgentTypes';
import { agentGlyph, agentGlyphColor, projectGlyph, projectGlyphColor } from '../glyphs';

describe('glyphs', () => {
  it('gives the built-in agent its reserved colour', () => {
    expect(agentGlyphColor(BUILTIN_ASSISTANT_SLUG)).toBe('#3a3a44');
  });

  it('keeps the colours ids had before the move', () => {
    expect(agentGlyphColor('research')).toBe('#6d9470');
    expect(agentGlyphColor('proj-abc')).toBe('#a17c45');
    expect(projectGlyphColor('research')).toBe('#c4843a');
    expect(projectGlyphColor('proj-abc')).toBe('#8b87f8');
  });

  it('moves another agent off the reserved colour', () => {
    // 'x' hashes to index 0, the built-in agent's colour.
    expect(agentGlyphColor('x')).toBe('#8a7aa8');
  });

  it('falls back to a letter for blank names', () => {
    expect(projectGlyph('  ')).toBe('P');
    expect(agentGlyph('')).toBe('A');
    expect(projectGlyph('boundary')).toBe('B');
  });
});
