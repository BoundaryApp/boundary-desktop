import React from 'react';
import type { AssistantStackErrorKind } from '../../shared/types/assistantStack';
import { Button } from '../components/ui/button';
import { openStackLocationLayer } from './stackLocationLayerEvents';

/**
 * The start-up screen's buttons for a failure the stack location can fix: **Stack location…**
 * when the stack on another computer couldn't be reached, **Use another computer…** when this
 * computer's container engine couldn't start. Nothing for other failures.
 */
export const StackLocationErrorActions: React.FC<{
  errorKind: AssistantStackErrorKind | undefined;
  variant?: 'secondary' | 'link';
}> = ({ errorKind, variant = 'secondary' }) => {
  if (errorKind === 'remote') {
    return (
      <Button variant={variant} type="button" onClick={() => openStackLocationLayer()}>
        Stack location…
      </Button>
    );
  }
  if (errorKind === 'engine') {
    return (
      <Button variant={variant} type="button" onClick={() => openStackLocationLayer({ choice: 'ssh' })}>
        Use another computer…
      </Button>
    );
  }
  return null;
};
