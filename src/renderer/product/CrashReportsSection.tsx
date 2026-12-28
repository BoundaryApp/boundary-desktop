import React, { useCallback, useEffect, useState } from 'react';
import { APP_NAME } from '../../shared/buildIdentity';
import type { CrashReportsView } from '../../shared/crashReports';
import { errorText } from '../../shared/utils/errorText';
import { SettingsRow, SettingsSection } from '@boundaryapp/ui/settings-section';
import { Callout } from '@boundaryapp/ui/alert';
import { Button } from '@boundaryapp/ui/button';
import { Switch } from '@boundaryapp/ui/switch';
import { useSheetAction } from '@boundaryapp/ui/use-sheet-action';

const LABEL = 'Send crash reports';

function hint(view: CrashReportsView): string {
  const base = `When ${APP_NAME} hits an error or crashes, it sends the type of failure and, for an error, where in the code it happened. It never sends your chats, files, passwords or folder names.`;
  return view.fromEnv ? `${base} Set by BOUNDARY_CRASH_REPORTS, so the switch has no effect.` : base;
}

/** The Send crash reports switch. Hidden in builds without a Sentry project. */
export function CrashReportsSection(): React.ReactElement | null {
  const [view, setView] = useState<CrashReportsView | null>(null);
  const action = useSheetAction();
  const { setError } = action;

  const refresh = useCallback(() => {
    void window.electronAPI.crashReports.get().then(setView, (err: unknown) => setError(errorText(err)));
  }, [setError]);

  useEffect(() => {
    refresh();
    return window.electronAPI.crashReports.onChanged(refresh);
  }, [refresh]);

  if (!view?.available) return null;

  const set = (on: boolean): void => {
    void action.run(() => window.electronAPI.crashReports.set(on)).then((result) => {
      if (result?.success === false) setError(result.error ?? 'The switch didn’t change.');
      refresh();
    });
  };

  const restart = (): void => {
    void action.run(() => window.electronAPI.crashReports.restart()).then((result) => {
      if (result?.success === false) setError(result.error ?? `${APP_NAME} didn’t restart.`);
    });
  };

  return (
    <SettingsSection id="settings-updates-crash-reports" title="Crash reports">
      <SettingsRow label={LABEL} hint={hint(view)}>
        <Switch checked={view.on} label={LABEL} disabled={view.fromEnv} onChange={set} />
      </SettingsRow>
      {view.restartNeeded ? (
        <SettingsRow label={`Takes effect when ${APP_NAME} restarts.`}>
          <Button type="button" disabled={action.busy} aria-busy={action.busy} onClick={restart}>
            {action.busy ? 'Restarting…' : 'Restart'}
          </Button>
        </SettingsRow>
      ) : null}
      {action.error ? <Callout variant="warn">{action.error}</Callout> : null}
    </SettingsSection>
  );
}
