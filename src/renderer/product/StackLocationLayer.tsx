import React from 'react';
import { Button } from '@boundaryapp/ui/button';
import { Sheet } from '@boundaryapp/ui/sheet';
import { StackLocationSection } from './StackLocationSection';
import './stackLocation.css';

/**
 * **Where the agent stack runs** in its own layer, above whichever screen shows, for the
 * start-up screen's **Stack location…** and **Use another computer…**. It needs no running
 * stack, so it is how the user gets back to this computer when the other one can't be reached.
 * The caller marks the app behind it inert while it's open.
 */
export const StackLocationLayer: React.FC<{ choice?: 'local' | 'ssh'; onClose: () => void }> = ({ choice, onClose }) => (
  <div className="workbench wb-page wb-stack-location-layer">
    <Sheet
      open
      onClose={onClose}
      titleId="stack-location-layer-title"
      title="Stack location"
      className="wb-sheet-wide"
      actions={
        <Button variant="secondary" type="button" onClick={onClose}>
          Close
        </Button>
      }
    >
      <StackLocationSection initialChoice={choice} />
    </Sheet>
  </div>
);
