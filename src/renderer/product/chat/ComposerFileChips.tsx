import React from 'react';
import { useAui, useAuiState } from '@assistant-ui/store';
import { Button } from '@boundaryapp/ui/button';
import { fileReferencesIn, withoutFileReference } from './fileReferences';
import { removeFromMessage } from './chatLabels';

/**
 * The composer's `@file:` references as chips above the input (ADR 0078 §6). They are read
 * from the text, so a typed reference shows too; × takes the reference out of the text.
 */
export const ComposerFileChips: React.FC = () => {
  const aui = useAui();
  // A string, so the selector's result compares equal while the references and their places
  // don't change. A moved reference re-renders, so × finds it where it now is.
  const tokens = useAuiState((s) =>
    fileReferencesIn(s.composer.text)
      .map((ref) => `${ref.start}:${ref.token}`)
      .join('\n')
  );
  if (!tokens) return null;
  const refs = fileReferencesIn(aui.composer.getState().text);
  return (
    <ul className="wb-file-chips" aria-label="Files in this message">
      {refs.map((ref) => {
        const name = ref.path.split('/').pop() || ref.path;
        return (
          <li key={`${ref.start}:${ref.token}`} className="wb-file-chip" title={ref.path}>
            <span className="wb-file-chip-name">{name}</span>
            <Button
              type="button"
              variant="quiet"
              size="icon-xs"
              aria-label={removeFromMessage(name)}
              onClick={() => {
                const text = aui.composer.getState().text;
                const current = fileReferencesIn(text).find(
                  (r) => r.start === ref.start && r.token === ref.token
                );
                if (current) aui.composer.setText(withoutFileReference(text, current));
              }}
            >
              ×
            </Button>
          </li>
        );
      })}
    </ul>
  );
};
