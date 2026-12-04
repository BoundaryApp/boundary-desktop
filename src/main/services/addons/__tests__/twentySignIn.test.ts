import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyOwnerPassword, LOGIN_LINK_TIMEOUT_MS, readOwnerLogin, twentyLoginLink, twentyPort } from '../twentySignIn';
import { stackFilesAt } from '../../stackHost/activeStack';
import { fakeSecretClipboard } from './secretClipboardFake';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import { signedInLocalSettings, writeTwentyWorkspace, twentyWorkspacesDir } from './twentyStoreFixtures';

import { localStackEndpoints } from '../../stackHost/localStackHost';
import { DEFAULT_ASSISTANT_STACK_PORTS } from '../../../../shared/assistantStackConstants';

const endpoints = localStackEndpoints(() => DEFAULT_ASSISTANT_STACK_PORTS);

const PASSWORD = 'pw-s3cret-value';
const TOKEN = 'tok/en+1=';
const WARN_NOT_SIGNED_IN = 'Boundary couldn’t sign you in to Twenty, so it opens at its sign-in page.';
const WARN_TIMED_OUT = 'Twenty took too long to answer, so it opens without signing in.';

let root: string;

function writeEnv(lines: string[]): void {
  fs.writeFileSync(path.join(root, '.env'), lines.join('\n') + '\n');
}

function writeWorkspace(id = 'ws-1', url = 'http://localhost:3000/'): void {
  writeTwentyWorkspace(twentyWorkspacesDir(root), 'main', signedInLocalSettings(id, url));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'twenty-signin-'));
  writeEnv(['TWENTY_USERNAME=owner@example.com', `TWENTY_PASSWORD=${PASSWORD}`]);
  writeWorkspace();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('twentyPort', () => {
  it('reads TWENTY_PORT from the stack .env', async () => {
    expect(await twentyPort(createFakeStackFiles({ 'stack:.env': 'TWENTY_PORT=3456\n' }))).toBe(3456);
  });

  it('falls back to 3000 when the port is missing or invalid', async () => {
    expect(await twentyPort(createFakeStackFiles())).toBe(3000);
    expect(await twentyPort(createFakeStackFiles({ 'stack:.env': 'TWENTY_PORT=70000\n' }))).toBe(3000);
  });
});

describe('readOwnerLogin', () => {
  it('reads the username and password from .env', async () => {
    expect(await readOwnerLogin(root)).toEqual({ username: 'owner@example.com', password: PASSWORD });
  });

  it('reads TWENTY_PASSWORD_FILE relative to the root, trimmed', async () => {
    fs.mkdirSync(path.join(root, 'secrets'));
    fs.writeFileSync(path.join(root, 'secrets', 'twenty'), `  ${PASSWORD}\n`);
    writeEnv(['TWENTY_USERNAME=owner@example.com', 'TWENTY_PASSWORD_FILE=secrets/twenty']);
    expect(await readOwnerLogin(root)).toEqual({ username: 'owner@example.com', password: PASSWORD });
  });

  it('reads an absolute TWENTY_PASSWORD_FILE', async () => {
    const file = path.join(root, 'abs-pw');
    fs.writeFileSync(file, PASSWORD);
    writeEnv(['TWENTY_USERNAME=owner@example.com', `TWENTY_PASSWORD_FILE=${file}`]);
    expect((await readOwnerLogin(root))?.password).toBe(PASSWORD);
  });

  it('is null without a username, a password, or a readable password file', async () => {
    writeEnv(['TWENTY_PASSWORD=x']);
    expect(await readOwnerLogin(root)).toBeNull();
    writeEnv(['TWENTY_USERNAME=a@example.com']);
    expect(await readOwnerLogin(root)).toBeNull();
    writeEnv(['TWENTY_USERNAME=a@example.com', 'TWENTY_PASSWORD_FILE=missing']);
    expect(await readOwnerLogin(root)).toBeNull();
    fs.rmSync(path.join(root, '.env'));
    expect(await readOwnerLogin(root)).toBeNull();
  });
});

describe('twentyLoginLink', () => {
  // What `crm.sh login-link` prints at v0.3.17: the link as the only stdout line on success;
  // `[crm] ERROR: …` on stderr and exit 1 on any failure, such as a remote workspace or
  // twenty-server not running.
  const LINK = `http://localhost:3000/verify?loginToken=${TOKEN}`;
  const files = () => stackFilesAt(root);
  const runner = (result: { code: number; stdout: string } | Error) =>
    vi.fn(async (_args: string[], _opts: { timeoutMs: number }) => {
      if (result instanceof Error) throw result;
      return result;
    });
  const plain = { url: 'http://localhost:3000/', signedIn: false };

  it('runs crm.sh login-link for main and opens the link it prints', async () => {
    const runCrm = runner({ code: 0, stdout: `${LINK}\n` });
    const result = await twentyLoginLink({ runCrm, port: 3000, endpoints, files: files() });
    expect(result).toEqual({ url: LINK, signedIn: true });
    expect(runCrm).toHaveBeenCalledWith(['login-link', '--slug', 'main'], { timeoutMs: LOGIN_LINK_TIMEOUT_MS });
  });

  it('never passes the owner password to the script', async () => {
    const runCrm = runner({ code: 0, stdout: LINK });
    await twentyLoginLink({ runCrm, port: 3000, endpoints, files: files() });
    expect(JSON.stringify(runCrm.mock.calls)).not.toContain(PASSWORD);
  });

  it.each([
    ['a non-zero exit (remote workspace, server off)', { code: 1, stdout: '' }, WARN_NOT_SIGNED_IN, 'failed'],
    ['empty stdout on exit 0', { code: 0, stdout: '' }, WARN_NOT_SIGNED_IN, 'no_link'],
    ['more than one stdout line', { code: 0, stdout: `[crm] note\n${LINK}\n` }, WARN_NOT_SIGNED_IN, 'no_link'],
    ['a line that is not a verify link', { code: 0, stdout: 'http://localhost:3000/\n' }, WARN_NOT_SIGNED_IN, 'no_link'],
    ['a verify link with no token', { code: 0, stdout: 'http://localhost:3000/verify?loginToken=\n' }, WARN_NOT_SIGNED_IN, 'no_link'],
    ['a link that is not http', { code: 0, stdout: `file:///verify?loginToken=${TOKEN}` }, WARN_NOT_SIGNED_IN, 'no_link'],
    ['a timeout', { code: 124, stdout: '' }, WARN_TIMED_OUT, 'timeout'],
    ['bash not starting', { code: 127, stdout: '' }, WARN_TIMED_OUT, 'timeout'],
    ['a thrown runner', new Error(`boom ${TOKEN}`), WARN_NOT_SIGNED_IN, 'failed'],
  ])('gives the plain address and a warning for %s', async (_name, outcome, warning, reason) => {
    const result = await twentyLoginLink({ runCrm: runner(outcome), port: 3000, endpoints, files: files() });
    expect(result).toEqual({ ...plain, warning, reason });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('adds a slash to the plain address when the workspace address lacks one', async () => {
    writeWorkspace('ws-1', 'http://localhost:3000');
    const result = await twentyLoginLink({ runCrm: runner({ code: 1, stdout: '' }), port: 3000, endpoints, files: files() });
    expect(result.url).toBe('http://localhost:3000/');
  });

  it('opens localhost on the port without running the script when no workspace is recorded', async () => {
    fs.rmSync(twentyWorkspacesDir(root), { recursive: true });
    const runCrm = runner({ code: 0, stdout: LINK });
    const result = await twentyLoginLink({ runCrm, port: 3100, endpoints, files: files() });
    expect(result).toEqual({ url: 'http://localhost:3100/', signedIn: false, warning: WARN_NOT_SIGNED_IN, reason: 'no_workspace' });
    expect(runCrm).not.toHaveBeenCalled();
  });
});

describe('copyOwnerPassword', () => {
  it('copies the owner password through the shared helper', async () => {
    const clipboard = fakeSecretClipboard();
    const setTimer = vi.fn();
    expect(await copyOwnerPassword({ root, clipboard, setTimer })).toBe(true);
    expect(clipboard.writeSecret).toHaveBeenCalledWith(PASSWORD);
    expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 60_000);
  });

  it('returns false and writes nothing without an owner login', async () => {
    fs.rmSync(path.join(root, '.env'));
    const clipboard = fakeSecretClipboard();
    expect(await copyOwnerPassword({ root, clipboard })).toBe(false);
    expect(clipboard.writeSecret).not.toHaveBeenCalled();
  });
});
