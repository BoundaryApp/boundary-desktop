import React, { useRef, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { Sheet } from '@boundaryapp/ui/sheet';
import { useDismiss } from '@boundaryapp/ui/use-dismiss';
import { AppPasswordWalkthrough } from '../../calendar/AppPasswordWalkthrough';
import { BugReportLayer } from '../BugReportLayer';

const closeSettings = vi.fn();
const closeNested = vi.fn();
const save = vi.fn();

/** The report layer over whatever the app shows, mounted beside it as ProductApp does. */
function App({ children }: { children: React.ReactNode }) {
  const [reporting, setReporting] = useState(true);
  return (
    <>
      <div inert={reporting}>{children}</div>
      {reporting ? <BugReportLayer screen="Settings" onClose={() => setReporting(false)} /> : null}
    </>
  );
}

async function open(children: React.ReactNode) {
  render(<App>{children}</App>);
  await act(async () => undefined);
}

const settings = (nested?: React.ReactNode) => (
  <Sheet open variant="side" onClose={closeSettings} label="Settings">
    {nested}
  </Sheet>
);
const report = () => screen.queryByRole('dialog', { name: 'Report a bug' });
/** From the focused field, as a real key press is. */
const pressEscape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

beforeEach(() => {
  vi.clearAllMocks();
  stubElectronAPI({ bugReport: { collect: vi.fn(() => new Promise(() => undefined)), save } });
});

describe('Escape with the bug report open', () => {
  it('closes the report over a Settings sheet, then the sheet', async () => {
    await open(settings());
    pressEscape();
    expect(report()).toBeNull();
    expect(closeSettings).not.toHaveBeenCalled();
    pressEscape();
    expect(closeSettings).toHaveBeenCalledTimes(1);
  });

  it('closes the report before a sheet nested in Settings', async () => {
    await open(settings(<Sheet open onClose={closeNested} label="Connect" />));
    pressEscape();
    expect(report()).toBeNull();
    expect(closeNested).not.toHaveBeenCalled();
    pressEscape();
    expect(closeNested).toHaveBeenCalledTimes(1);
    expect(closeSettings).not.toHaveBeenCalled();
  });

  it('closes nothing while the report is busy', async () => {
    let finish: (value: unknown) => void = () => undefined;
    save.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await open(settings(<Sheet open onClose={closeNested} label="Connect" />));
    fireEvent.change(screen.getByLabelText('What went wrong?'), { target: { value: 'It broke.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save as file…' }));
    pressEscape();
    expect(report()).toBeTruthy();
    expect(closeNested).not.toHaveBeenCalled();
    expect(closeSettings).not.toHaveBeenCalled();
    await act(async () => finish({ success: true, saved: true }));
    pressEscape();
    expect(report()).toBeNull();
  });

  it('leaves a popover behind the report open', async () => {
    const dismiss = vi.fn();
    function Popover() {
      const ref = useRef<HTMLDivElement>(null);
      useDismiss(ref, true, dismiss);
      return <div ref={ref}>Explainer</div>;
    }
    await open(<Popover />);
    pressEscape();
    expect(report()).toBeNull();
    expect(dismiss).not.toHaveBeenCalled();
    pressEscape();
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('leaves the app password walkthrough behind the report open', async () => {
    const onClose = vi.fn();
    await open(settings(<AppPasswordWalkthrough onDone={vi.fn()} onClose={onClose} />));
    pressEscape();
    expect(report()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(closeSettings).not.toHaveBeenCalled();
  });
});
