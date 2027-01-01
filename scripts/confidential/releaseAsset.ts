/** Putting a signed file on the public `update-feed` release, for the publish commands. */
import { execFileSync } from 'node:child_process';
import { activeKey, ask } from './terminal';

const RELEASE = 'update-feed';
const REPOSITORY = 'BoundaryApp/boundary-desktop';

/** Where the release's files are served. */
export const RELEASE_URL = `https://github.com/${REPOSITORY}/releases/download/${RELEASE}`;

const uploadArgs = (file: string): string[] => ['release', 'upload', RELEASE, file, '--repo', REPOSITORY, '--clobber'];

/** The upload as a command for a person to run. */
export function uploadCommand(file: string): string {
  return `gh ${uploadArgs(file).join(' ')}`;
}

export interface ReleaseDeps {
  /** Uploads `file` under its own name, replacing the asset that has it. */
  upload(file: string): Promise<void>;
  confirm(question: string): Promise<boolean>;
  readKey(spare: boolean): Promise<string>;
  print(line: string): void;
  now(): number;
  /** Waits between two looks at the published file. */
  wait(): Promise<void>;
}

/** The real terminal, release and keychain, whose item `service` holds the active key. */
export function releaseDeps(service: string): ReleaseDeps {
  return {
    upload: async (file) => {
      execFileSync('gh', uploadArgs(file), { stdio: 'inherit' });
    },
    confirm: async (question) => ask(`${question} Type yes:`) === 'yes',
    readKey: async (spare) => (spare ? ask('Spare signing key (hidden):', true) : activeKey(service)),
    print: (line) => console.log(line),
    now: Date.now,
    wait: () => new Promise((resolve) => setTimeout(resolve, 10_000)),
  };
}

/** Looks at the published file after an upload, beyond the first: two minutes at 10 s each. */
const SERVED_RETRIES = 12;

/** Whether the release serves `bytes`. GitHub can serve the last file, or a 404, for a minute or so after an upload. */
export async function served(
  bytes: Buffer,
  download: () => Promise<Uint8Array | null>,
  deps: Pick<ReleaseDeps, 'print' | 'wait'>
): Promise<boolean> {
  for (let retries = 0; ; retries += 1) {
    const file = await download().catch((): null => null);
    if (file !== null && bytes.equals(file)) return true;
    if (retries === SERVED_RETRIES) return false;
    if (retries === 0) deps.print('Uploaded. Waiting for GitHub to serve it, for up to two minutes.');
    await deps.wait();
  }
}
