import { BUILTIN_ASSISTANT_SLUG } from '../../../shared/types/hermesAgentTypes';

/** A stable index into a list of `length` entries, derived from `id`. */
function hashIndex(id: string, length: number): number {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash + id.charCodeAt(i) * (i + 1)) % length;
  }
  return hash;
}

export function projectGlyph(name: string): string {
  const ch = name.trim().charAt(0);
  return ch ? ch.toUpperCase() : 'P';
}

const GLYPH_COLORS = ['#c4a574', '#6f8fa3', '#8b87f8', '#86c089', '#c4843a'];

export function projectGlyphColor(id: string): string {
  return GLYPH_COLORS[hashIndex(id, GLYPH_COLORS.length)] ?? GLYPH_COLORS[0];
}

/** Agent mini-glyph letter from display name. */
export function agentGlyph(displayName: string): string {
  const ch = displayName.trim().charAt(0);
  return ch ? ch.toUpperCase() : 'A';
}

const BUILTIN_AGENT_COLOR = '#3a3a44';

const AGENT_GLYPH_COLORS = [
  BUILTIN_AGENT_COLOR,
  '#8a7aa8',
  '#6f8fa3',
  '#6d9470',
  '#a17c45',
  '#b07a5a',
];

/** The built-in agent's colour is reserved: another agent that hashes to it takes the next one. */
export function agentGlyphColor(slug: string): string {
  if (slug === BUILTIN_ASSISTANT_SLUG) return BUILTIN_AGENT_COLOR;
  const color = AGENT_GLYPH_COLORS[hashIndex(slug, AGENT_GLYPH_COLORS.length)] ?? AGENT_GLYPH_COLORS[0];
  return color === BUILTIN_AGENT_COLOR ? AGENT_GLYPH_COLORS[1]! : color;
}
