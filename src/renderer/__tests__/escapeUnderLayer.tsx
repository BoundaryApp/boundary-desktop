import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { Sheet } from '@boundaryapp/ui/sheet';
import { EscapeDepthContext, LAYER_DEPTH } from '@boundaryapp/ui/use-dismiss';

/** Opens a sheet in a layer over the mounted screen, as the bug report is, presses Escape and takes the layer away. */
export function pressEscapeUnderLayer(): void {
  const close = vi.fn();
  const layer = render(
    <EscapeDepthContext.Provider value={LAYER_DEPTH}>
      <Sheet open onClose={close} label="Layer" />
    </EscapeDepthContext.Provider>
  );
  fireEvent.keyDown(layer.getByRole('dialog', { name: 'Layer' }), { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
  layer.unmount();
}
