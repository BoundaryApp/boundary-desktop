import { execFileSync, execSync } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

// Windows names the variable `Path`; a second `PATH` key beside it would be ambiguous for the child.
const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
const pathWithBun = [join(homedir(), '.bun', 'bin'), process.env[pathKey]]
  .filter(Boolean)
  .join(delimiter);

// Every workflow installs through here, so the lockfile is frozen as in check.mjs and land: an
// install that would change bun.lock fails instead of resolving versions nobody locked.
// BOUNDARY_UNFROZEN_INSTALL=1 lets a local run update bun.lock after editing package.json.
const frozen = process.env.BOUNDARY_UNFROZEN_INSTALL !== '1';
execSync(frozen ? 'bun install --frozen-lockfile' : 'bun install', {
  stdio: 'inherit',
  env: { ...process.env, [pathKey]: pathWithBun },
});

// Electron 45 has no postinstall: the first `require('electron')` downloads the binary. Without
// this step that happens inside a test worker mid-suite, and a failed download fails whichever
// test loaded the real module. install.js exits at once when the binary is already there.
const electronInstall = join('node_modules', 'electron', 'install.js');
const attempts = 3;
for (let attempt = 1; ; attempt++) {
  try {
    execFileSync(process.execPath, [electronInstall], { stdio: 'inherit' });
    break;
  } catch (error) {
    if (attempt === attempts) throw error;
    console.warn(`Electron download failed (attempt ${attempt} of ${attempts}), retrying.`);
  }
}
