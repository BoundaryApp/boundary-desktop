import React from 'react';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import { HomeIcon, ProjectGlyph } from './ProjectGlyph';

/**
 * A scope's name in a list, shaped like the top bar's scope chip but not a button (ADR 0084 §8):
 * a search group's heading and each All chats row. `project` null is Home.
 */
export const ScopeTag: React.FC<{ project: HermesProjectRecord | null }> = ({ project }) => (
  <span className="wb-scope-tag" title={project?.name ?? 'Home'}>
    {project ? <ProjectGlyph project={project} inline size={11} /> : <HomeIcon />}
    <span className="wb-scope-name">{project?.name ?? 'Home'}</span>
  </span>
);
