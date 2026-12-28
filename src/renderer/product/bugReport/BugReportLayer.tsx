import React from 'react';
import { EscapeDepthContext, LAYER_DEPTH } from '@boundaryapp/ui/use-dismiss';
import { BugReportSheet } from './BugReportSheet';

/**
 * The report sheet's own layer, above whichever screen is showing. The caller marks the app
 * behind it inert while it's open, and its depth gives it Escape before any sheet there.
 */
export const BugReportLayer: React.FC<{ screen: string; onClose: () => void }> = ({ screen, onClose }) => (
  <div className="workbench wb-page wb-report-layer">
    <EscapeDepthContext.Provider value={LAYER_DEPTH}>
      <BugReportSheet screen={screen} onClose={onClose} />
    </EscapeDepthContext.Provider>
  </div>
);
