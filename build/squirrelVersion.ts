/**
 * Digits each numeric prerelease identifier gets in the version Squirrel.Windows sees. Three
 * digits order builds 1 to 999 of one version line.
 */
export const SQUIRREL_PRERELEASE_DIGITS = 3;

/**
 * The version to write into the Windows nupkg, which names the package in `RELEASES` and the
 * `app-<version>` folder Squirrel installs to.
 *
 * electron-winstaller's own conversion drops the prerelease dots (`0.0.2-beta.9` becomes
 * `0.0.2-beta9`), and Squirrel.Windows compares the prerelease tag as text, ignoring case, so
 * `beta10` sorts before `beta9` and Squirrel refuses that update. This pads each numeric
 * identifier before dropping the dots (`beta009`, `beta010`), so text order matches semver order
 * within a version line. The core version is compared as numbers, so a line that starts padded
 * still updates from an unpadded build of an earlier version. Within one version line, every
 * build Squirrel installs must use the same form: `beta002` sorts before `beta1`.
 *
 * The app, its feeds and its update checks keep the dotted version from package.json. Build
 * metadata (`+...`) is dropped, as electron-winstaller drops it.
 *
 * Throws for a numeric identifier wider than {@link SQUIRREL_PRERELEASE_DIGITS}, which this form
 * can't order.
 */
export function squirrelVersion(version: string): string {
  const [withoutBuild] = version.split('+');
  const dash = withoutBuild.indexOf('-');
  if (dash < 0) return withoutBuild;
  const core = withoutBuild.slice(0, dash);
  const identifiers = withoutBuild.slice(dash + 1).split('.');
  const padded = identifiers.map((identifier) => {
    if (!/^\d+$/.test(identifier)) return identifier;
    if (identifier.length > SQUIRREL_PRERELEASE_DIGITS) {
      throw new Error(
        `${version}: Squirrel.Windows can't order prerelease number ${identifier}; ` +
          `the padded form holds ${SQUIRREL_PRERELEASE_DIGITS} digits`,
      );
    }
    return identifier.padStart(SQUIRREL_PRERELEASE_DIGITS, '0');
  });
  return `${core}-${padded.join('')}`;
}
