import { type ChildProcess, execFileSync } from 'node:child_process';
import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import fs from 'node:fs';
import path from 'node:path';
import { circlesNetworkExternals, mainExternals } from './build/externals';
import { squirrelVersion } from './build/squirrelVersion';

/** Project root — forge.config.ts always lives at the workspace root. */
const projectRoot = process.cwd();

/**
 * Vite externalizes native / heavy Node packages, but Forge's Vite plugin does not
 * copy node_modules into the asar. Copy those packages (and production deps) after
 * packager's file copy so runtime `require()` / `import` can resolve them.
 * @see https://github.com/electron/forge/issues/3738
 */
/**
 * Optional native addons of quickbit-universal and simdle-universal, under Hypercore. Both are
 * `optionalDependencies` there, and each wrapper loads its addon in a try/catch with a JavaScript
 * fallback, so the app runs without them. The tree below follows `dependencies` only, so they are
 * named as roots, and they are the only roots a build may be missing.
 */
const OPTIONAL_NATIVE_ROOTS = ['quickbit-native', 'simdle-native'];

const VITE_EXTERNAL_PACKAGE_ROOTS = [...mainExternals, ...circlesNetworkExternals, ...OPTIONAL_NATIVE_ROOTS];

function readPackageJson(packageName: string, fromDir: string): { dependencies?: Record<string, string> } | null {
  const direct = path.join(fromDir, 'node_modules', ...packageName.split('/'), 'package.json');
  if (fs.existsSync(direct)) {
    return JSON.parse(fs.readFileSync(direct, 'utf8')) as { dependencies?: Record<string, string> };
  }
  return null;
}

function collectPackageTree(roots: readonly string[], sourceRoot: string): string[] {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const pkg = readPackageJson(name, sourceRoot);
    if (!pkg?.dependencies) continue;
    for (const dep of Object.keys(pkg.dependencies)) {
      queue.push(dep);
    }
  }
  return [...seen];
}

/**
 * Whether to copy a path inside a package. Holepunch addons ship a `prebuilds/<platform>-<arch>`
 * folder for every target (175 MB for rocksdb-native alone); only the one being packaged is
 * kept. require-addon picks the folder named for the running platform and arch (`-musl` and
 * other suffixes are variants of it), so nothing else is ever loaded, and osx-sign would otherwise
 * meet Linux, Windows and iOS binaries. `.bare` files are the same addons built for the Bare
 * runtime, which Node never loads; left in, they would be unsigned Mach-O files inside the asar.
 * Prebuilds that are files rather than folders, such as better-sqlite3's, are left alone.
 */
function isPrebuildForTarget(srcPath: string, platform: string, arch: string): boolean {
  if (srcPath.endsWith('.bare')) return false;
  const parts = srcPath.split(path.sep);
  const at = parts.lastIndexOf('prebuilds');
  if (at === -1 || at !== parts.length - 2 || !fs.statSync(srcPath).isDirectory()) return true;
  const [folderPlatform, folderArchs = ''] = parts[at + 1].split('-');
  if (folderPlatform !== platform) return false;
  const archs = folderArchs.split('+');
  return arch === 'universal' && platform === 'darwin'
    ? archs.includes('arm64') || archs.includes('x64')
    : archs.includes(arch);
}

async function copyViteExternalPackages(buildPath: string, platform: string, arch: string): Promise<string[]> {
  const sourceRoot = projectRoot;
  const sourceNodeModules = path.join(sourceRoot, 'node_modules');
  const destNodeModules = path.join(buildPath, 'node_modules');
  const missingRoots = VITE_EXTERNAL_PACKAGE_ROOTS.filter(
    (name) => !OPTIONAL_NATIVE_ROOTS.includes(name) && !readPackageJson(name, sourceRoot),
  );
  if (missingRoots.length > 0) {
    throw new Error(
      `[forge] Vite externals missing from node_modules, so the packaged app could not load them: ${missingRoots.join(', ')}`,
    );
  }
  const packages = collectPackageTree(VITE_EXTERNAL_PACKAGE_ROOTS, sourceRoot);
  const copied: string[] = [];
  const missing: string[] = [];

  await fs.promises.mkdir(destNodeModules, { recursive: true });

  for (const packageName of packages) {
    const relParts = packageName.split('/');
    const sourcePath = path.join(sourceNodeModules, ...relParts);
    const destPath = path.join(destNodeModules, ...relParts);
    if (!fs.existsSync(sourcePath)) {
      missing.push(packageName);
      continue;
    }
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    await fs.promises.cp(sourcePath, destPath, {
      recursive: true,
      preserveTimestamps: true,
      filter: (srcPath) => isPrebuildForTarget(srcPath, platform, arch),
    });
    copied.push(packageName);
  }

  if (missing.length > 0) {
    console.warn('[forge] Missing packages while copying Vite externals:', missing.join(', '));
  }

  return copied;
}

/** Private experiments, one folder each; absent from the public repository. */
const experimentsDir = path.join(projectRoot, 'src', 'experiments');

/**
 * Copy each experiment's `resources/` entries next to the extra resources (outside asar), where
 * the packaged app looks for them.
 */
async function copyExperimentResources(buildPath: string): Promise<void> {
  if (!fs.existsSync(experimentsDir)) return;
  const experiments = await fs.promises.readdir(experimentsDir, { withFileTypes: true });
  for (const experiment of experiments) {
    if (!experiment.isDirectory()) continue;
    const source = path.join(experimentsDir, experiment.name, 'resources');
    if (!fs.existsSync(source)) continue;
    for (const entry of await fs.promises.readdir(source)) {
      await fs.promises.cp(path.join(source, entry), path.join(buildPath, '..', entry), {
        recursive: true,
        preserveTimestamps: true,
      });
    }
  }
}

const appleId = process.env.APPLE_ID;
const appleIdPassword = process.env.APPLE_APP_SPECIFIC_PASSWORD;
const appleTeamId = process.env.APPLE_TEAM_ID;
const canNotarize = Boolean(appleId && appleIdPassword && appleTeamId);
// Enable signing in CI (OSX_SIGN=1 / CSC_NAME) or whenever notarize credentials are present.
// Omit locally so unsigned `make` / `dist:mac` still succeed without a Developer ID.
const shouldSign = Boolean(
  process.env.OSX_SIGN === '1' ||
    process.env.OSX_SIGN === 'true' ||
    process.env.CSC_NAME ||
    canNotarize
);

const appBundleId = process.env.BOUNDARY_APP_ID || 'com.boundary.desktop';
// Packager swaps the extension for the platform: icon.icns on macOS, icon.ico on Windows.
const appIcon = process.env.BOUNDARY_APP_ICON || 'src/assets/icon.icns';
// Setup.exe's icon. A BOUNDARY_APP_ICON build without a matching .ico falls back to the default.
const appIconIco = appIcon.replace(/\.[^./\\]+$/, '') + '.ico';
const setupIcon = fs.existsSync(appIconIco) ? appIconIco : 'src/assets/icon.ico';
const appDisplayName = process.env.BOUNDARY_APP_NAME || 'Boundary';
// macOS shows this when the calendar helper asks for access. The helper's embedded Info.plist
// carries the same text. The 13 floor is Electron's own (LSMinimumSystemVersion in its Info.plist),
// so the pre-14 NSCalendarsUsageDescription key is set as well.
const calendarUsageText = `${appDisplayName} lets the agents you choose read your calendars and, when you approve, change them.`;

/**
 * Builds the Swift calendar helper into resources/calendar-helper (the same script as
 * `bun run build:calendar-helper`) and copies it next to the app's other extra resources.
 * Only darwin builds carry it; other platforms skip it.
 */
function copyCalendarHelper(buildPath: string, platform: string): void {
  if (platform !== 'darwin') return;
  execFileSync(
    process.execPath,
    [
      path.join(projectRoot, 'scripts', 'build-calendar-helper.mjs'),
      '--universal',
      '--app-id',
      appBundleId,
      '--usage-text',
      calendarUsageText,
    ],
    { stdio: 'inherit', cwd: projectRoot }
  );
  fs.cpSync(
    path.join(projectRoot, 'resources', 'calendar-helper'),
    path.join(buildPath, '..', 'calendar-helper'),
    { recursive: true, preserveTimestamps: true }
  );
}

const config: ForgeConfig = {
  hooks: {
    packageAfterCopy: async (_config, buildPath, _electronVersion, platform, arch) => {
      await copyViteExternalPackages(buildPath, platform, arch);
      await copyExperimentResources(buildPath);
      copyCalendarHelper(buildPath, platform);
    },
    // Electron names the app from productName before any JS runs. That name sets userData, which
    // stores read during import, ahead of app.setName. After prune because the Vite plugin rewrites
    // this file from the project's copy in packageAfterCopy.
    packageAfterPrune: async (_config, buildPath) => {
      const appName = process.env.BOUNDARY_APP_NAME;
      if (!appName) return;
      const manifestPath = path.join(buildPath, 'package.json');
      const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
      await fs.promises.writeFile(manifestPath, JSON.stringify({ ...manifest, productName: appName }, null, 2));
    },
    postStart: async (_config, child: ChildProcess) => {
      let forgeExiting = false;
      const exitForge = (code: number) => {
        if (forgeExiting) return;
        forgeExiting = true;
        process.exit(code);
      };

      child.on('exit', (code) => {
        exitForge(code ?? 0);
      });

      const killChildAndExitForge = (signal: 'SIGINT' | 'SIGTERM') => {
        if (child.exitCode !== null) {
          exitForge(signal === 'SIGINT' ? 130 : 143);
          return;
        }
        child.kill('SIGTERM');
        const forceKillTimer = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill('SIGKILL');
          }
          exitForge(signal === 'SIGINT' ? 130 : 143);
        }, 5000);
        forceKillTimer.unref();
      };

      process.on('SIGINT', () => killChildAndExitForge('SIGINT'));
      process.on('SIGTERM', () => killChildAndExitForge('SIGTERM'));
    },
  },
  packagerConfig: {
    // Unpack native .node binaries; AutoUnpackNativesPlugin expands this further.
    asar: {
      unpack: '**/*.{node,dylib,dll,so}',
    },
    // macOS app metadata
    appBundleId,
    // A build with its own id and name installs beside this one, with its own data.
    ...(process.env.BOUNDARY_APP_NAME ? { name: process.env.BOUNDARY_APP_NAME } : {}),
    appCategoryType: 'public.app-category.developer-tools',
    // Ensure proper app name and metadata
    appCopyright: '© 2025-2026 Keith Axline',
    // appVersion and buildVersion default to package.json's version, which releases are cut from.
    icon: appIcon,
    // macOS shows these in its camera and microphone prompts. Without them a signed build is
    // stopped the first time a page asks for media.
    extendInfo: {
      NSCameraUsageDescription: `${appDisplayName} uses the camera for video calls you start or join.`,
      NSMicrophoneUsageDescription: `${appDisplayName} uses the microphone for calls you start or join.`,
      NSCalendarsFullAccessUsageDescription: calendarUsageText,
      NSCalendarsUsageDescription: calendarUsageText,
    },
    // Podman/compose helpers must live outside the asar (executable + notarization).
    // Populate via ./scripts/fetch-container-runtime.sh before packaging.
    // Assistant compose overlay ships beside container-runtime for stack ownership.
    // Third-party licence texts ship in Resources/licenses.
    extraResource: ['./resources/container-runtime', './resources/assistant', './resources/licenses', './resources/confidential'],
    ...(shouldSign
      ? {
          // CSC_NAME selects a specific identity; otherwise osx-sign auto-selects Developer ID.
          osxSign: {
            ...(process.env.CSC_NAME ? { identity: process.env.CSC_NAME } : {}),
            // Packager defaults this to true and, with Forge's quiet output, drops the
            // error, leaving an ad-hoc signed app that only fails later at notarization.
            continueOnError: false,
            // krunkit/vfkit need hypervisor + virtualization. Signing them with
            // the Electron-only entitlements causes Hardened Runtime abort trap.
            optionsForFile: (filePath: string) => {
              const isContainerHelper = filePath.includes(
                `${path.sep}container-runtime${path.sep}`
              );
              // The calendar helper is the process that asks for calendar access, so it gets only
              // that entitlement.
              const isCalendarHelper = filePath.includes(
                `${path.sep}calendar-helper${path.sep}`
              );
              return {
                entitlements: isContainerHelper
                  ? path.join(
                      projectRoot,
                      'build/entitlements.mac.container-helper.plist'
                    )
                  : isCalendarHelper
                    ? path.join(
                        projectRoot,
                        'build/entitlements.mac.calendar-helper.plist'
                      )
                    : path.join(projectRoot, 'build/entitlements.mac.plist'),
                hardenedRuntime: true,
              };
            },
          },
        }
      : {}),
    // Skip notarization when Apple credentials are unset (local unsigned builds).
    ...(canNotarize
      ? {
          osxNotarize: {
            appleId: appleId!,
            appleIdPassword: appleIdPassword!,
            teamId: appleTeamId!,
          },
        }
      : {}),
  },
  // Rebuild nothing. better-sqlite3 and the Holepunch addons (sodium-native, udx-native,
  // rocksdb-native and the rest) ship N-API prebuilds that load in both Node and Electron.
  // ssh2's crypto addon and cpu-features are optional: @electron/rebuild skips ssh2's (its
  // binding.gyp isn't at the package root) and doesn't produce cpu-features, and ssh2 falls back
  // to JS crypto without either. An empty list also stops Forge rewriting .node files in place.
  rebuildConfig: {
    onlyModules: [],
  },
  makers: [
    // Squirrel installs to %LocalAppData%\<name> and updates whatever is installed under that
    // name. It defaults to the package name, so a build with its own instance gets its own.
    // The nupkg gets a padded prerelease so Squirrel orders beta.10 after beta.9; see
    // build/squirrelVersion.ts. Forge's list of make outputs still names the nupkg with the
    // unpadded version, so look for it in out/make rather than trusting that list.
    new MakerSquirrel({
      setupIcon,
      version: squirrelVersion(
        (JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as { version: string }).version,
      ),
      ...(process.env.BOUNDARY_INSTANCE ? { name: process.env.BOUNDARY_INSTANCE.replace(/-/g, '_') } : {}),
    }),
    new MakerZIP({}, ['darwin']),
    // The mounted disk image shows the app icon instead of a generic drive.
    new MakerDMG({ icon: appIcon }, ['darwin']),
    // Packager names the Linux executable after productName; the installers default to the
    // package name, so they're told. executableName would rename the macOS binary too.
    new MakerRpm({ options: { bin: appDisplayName, icon: 'src/assets/icon.png' } }),
    new MakerDeb({ options: { bin: appDisplayName, icon: 'src/assets/icon.png' } }),
  ],
  plugins: [
    new AutoUnpackNativesPlugin({}),
    new VitePlugin({
      // `build` can specify multiple entry builds, which can be Main process, Preload scripts, Worker process, etc.
      // If you are familiar with Vite configuration, it will look really familiar.
      build: [
        {
          // `entry` is just an alias for `build.lib.entry` in the corresponding file of `config`.
          entry: 'src/main/index.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          entry: 'src/preload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // Host bridge utilityProcess (ADR 0027), forked by hostBridgeService.ts.
          entry: 'src/main/services/hostBridge/bridgeProcess.ts',
          config: 'vite.hostBridge.config.ts',
          target: 'main',
        },
        {
          // Circles network utilityProcess (ADR 0032 §1), forked by circles/networkSpike.ts.
          entry: 'packages/circles/src/main/networkProcess.ts',
          config: 'vite.circlesNetwork.config.ts',
          target: 'main',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts',
        },
      ],
    }),
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
