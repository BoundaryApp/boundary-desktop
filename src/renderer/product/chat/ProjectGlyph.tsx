import React from 'react';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { inferenceSlotLabel } from '../../../shared/inferenceDisplay';
import { projectGlyph, projectGlyphColor } from './glyphs';

/** Home's house, in the scope header, the switcher and the scope chip. */
export const HomeIcon: React.FC<{ size?: number }> = ({ size }) => (
  <svg
    className="wb-home-icon"
    viewBox="0 0 16 16"
    width={size}
    height={size}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M2.5 7.2 8 2.8l5.5 4.4V13.5h-11z" />
  </svg>
);

interface ProjectGlyphProps {
  /** null draws Home's house (ADR 0084 §2). */
  project: Pick<HermesProjectRecord, 'id' | 'name' | 'inference'> | null;
  /** The 14px glyph that sits in a line of text (breadcrumbs, list rows). */
  inline?: boolean;
  /** Width and height in px, for an inline glyph drawn smaller or larger than 14. */
  size?: number;
  /** Show the dot for a project that pins its own inference default. */
  pin?: boolean;
  /** Grey, for a folder that can't become a project. */
  muted?: boolean;
}

/**
 * A project's coloured initial. It is decorative: the project's name is always beside it,
 * so screen readers skip it.
 */
export const ProjectGlyph: React.FC<ProjectGlyphProps> = ({
  project,
  inline = false,
  size,
  pin = false,
  muted = false,
}) => {
  const none = !project || muted;
  const className = `wb-glyph${inline ? ' wb-glyph-inline' : ''}${none ? ' is-none' : ''}`;
  const dimensions = size ? { width: size, height: size } : undefined;
  if (!project) {
    return (
      <span className={className} style={dimensions} aria-hidden="true">
        <HomeIcon />
      </span>
    );
  }
  const mode = project.inference?.mode ?? 'inherit';
  return (
    <span
      className={className}
      style={muted ? dimensions : { background: projectGlyphColor(project.id), ...dimensions }}
      aria-hidden="true"
    >
      {projectGlyph(project.name)}
      {pin && mode !== 'inherit' ? (
        <span
          className={`wb-inf-pin ${mode === 'local' ? 'is-local' : 'is-cloud'}`}
          title={`${inferenceSlotLabel(mode)} default`}
        />
      ) : null}
    </span>
  );
};
