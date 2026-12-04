/**
 * Squirrel.Windows runs the app with `--squirrel-install`, `--squirrel-updated`,
 * `--squirrel-uninstall` or `--squirrel-obsolete` and waits for it to exit.
 * electron-squirrel-startup handles those: it spawns Update.exe to add or remove shortcuts and
 * calls `app.quit()` when Update.exe closes.
 *
 * On those runs nothing else in main may load: its modules open stores in userData as they
 * import, and its startup takes the single-instance lock and runs migrations. src/main/index.ts
 * imports this module first. On a Squirrel event the top-level `await` below never settles, so
 * no module imported after this one is evaluated. On a normal launch the `await` is not
 * reached and evaluation continues synchronously, so nothing is deferred past `ready`.
 */
import { app } from 'electron';
import started from 'electron-squirrel-startup';

/**
 * Squirrel kills the app after 15 seconds on install and update and after 10 on uninstall and
 * obsolete (`CancelAfter` in Squirrel.Windows' UpdateManager.ApplyReleases.cs). Exit before the
 * shorter one if Update.exe never closes, so the app always ends the run itself.
 */
const SQUIRREL_EXIT_DEADLINE_MS = 8_000;

export const squirrelEvent = Boolean(started);

if (squirrelEvent) {
  setTimeout(() => app.exit(0), SQUIRREL_EXIT_DEADLINE_MS);
  await new Promise<never>(() => undefined);
}
