import { describe, expect, it, vi } from 'vitest';
import type { AliasConnectInput } from '../../../../shared/types/addons';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import type { AddonScriptOutcome } from '../addonScript';
import { emailAliasAvailable, readAliasAccounts } from '../emailAliasAddon';
import {
  aliasConnectInput,
  changeAlias,
  connectAliasAccount,
  disconnectAliasAccount,
  listAliases,
  type AliasDeps,
} from '../emailAliases';

// Stack v0.3.25: `addon.sh connect email-alias` runs alias.sh connect (step check), stores the
// account (register) and reloads. alias.sh list|enable|disable|delete print one done or error line.

const done = (fields: Record<string, unknown> = {}): AddonScriptOutcome => ({ kind: 'done', done: { phase: 'done', ...fields }, lines: [] });
const error = (code: string, message = '', step: string | null = 'check'): AddonScriptOutcome => ({
  kind: 'error',
  error: code,
  message,
  step,
  logTail: [],
  lines: [],
});

const KEY = 'sl-key-123';
const ROW = { id: '7', address: 'k3x9@alias.example', origin: 'shop.example.com', created: '2026-12-22', enabled: true };
const HOME = { 'userContent:addons/email-alias/instances/home.json': '{"service":"simplelogin","url":"https://app.simplelogin.io"}' };

function fake(
  options: { on?: boolean; storeOnConnect?: boolean; stored?: Record<string, string>; enable?: AddonScriptOutcome; replies?: Record<string, AddonScriptOutcome> } = {}
) {
  const calls: { script: string; args: string[]; input?: unknown; secretKeys?: readonly string[] }[] = [];
  const log = vi.fn();
  const files = createFakeStackFiles({ 'stack:.env': `EMAIL_ALIAS_ENABLED=${options.on === false ? 0 : 1}\n`, ...options.stored });
  const deps: AliasDeps = {
    run: async (script, args, opts = {}) => {
      calls.push({ script, args, input: opts.input, secretKeys: opts.secretKeys });
      if (args[0] === 'connect' && options.storeOnConnect) {
        for (const [k, v] of Object.entries(HOME)) files.files.set(k, v);
      }
      return options.replies?.[args[0]!] ?? done();
    },
    files: () => files,
    enable: async () => {
      calls.push({ script: 'enable', args: [] });
      return options.enable ?? done();
    },
    exclusive: (work) => work(),
    log,
  };
  return { deps, calls, log };
}

const input = (fields: Partial<AliasConnectInput> = {}): AliasConnectInput => ({
  slug: 'home',
  service: 'simplelogin',
  url: 'https://app.simplelogin.io',
  apiKey: KEY,
  domain: '',
  replace: false,
  ...fields,
});

describe('emailAliasAvailable', () => {
  const tree = {
    'stack:addons/email-alias/addon.json': '{"builtin":{"flag":"EMAIL_ALIAS_ENABLED"},"instances":{}}',
    'stack:scripts/addon.sh': '#',
    'stack:scripts/alias.sh': '#',
  };
  it('needs the manifest and both scripts', async () => {
    expect(await emailAliasAvailable(createFakeStackFiles(tree))).toBe(true);
    for (const missing of Object.keys(tree)) {
      const rest = Object.fromEntries(Object.entries(tree).filter(([k]) => k !== missing));
      expect(await emailAliasAvailable(createFakeStackFiles(rest))).toBe(false);
    }
    expect(await emailAliasAvailable(createFakeStackFiles({ ...tree, 'stack:addons/email-alias/addon.json': '{' }))).toBe(false);
  });
});

describe('readAliasAccounts', () => {
  it('gives name, service, host and domain, with addy.io’s host when no address is stored', async () => {
    const files = createFakeStackFiles({
      'userContent:addons/email-alias/instances/work.json': '{"service":"addy","domain":"mail.example.com"}',
      ...HOME,
      'userContent:addons/email-alias/instances/other.json': '{"service":"else"}',
      'userContent:addons/email-alias/secrets/home.api_key': KEY,
    });
    const accounts = await readAliasAccounts(files);
    expect(accounts).toEqual([
      { slug: 'home', service: 'simplelogin', host: 'app.simplelogin.io', domain: '' },
      { slug: 'work', service: 'addy', host: 'app.addy.io', domain: 'mail.example.com' },
    ]);
    expect(JSON.stringify(accounts)).not.toContain(KEY);
  });
});

describe('aliasConnectInput', () => {
  it('trims, and refuses a bad name, service, address, domain or a missing key', () => {
    expect(aliasConnectInput({ ...input(), apiKey: ` ${KEY}\n`, domain: ' Mail.Example.com ' })).toEqual(input({ domain: 'mail.example.com' }));
    for (const bad of [
      { slug: 'Home' },
      { service: 'other' },
      { url: 'http://alias.example.com' },
      { url: 'https://u:p@alias.example.com' },
      { url: 'https://alias.example.com/?a=1' },
      { domain: 'me@example.com' },
      { apiKey: ' ' },
    ]) {
      expect(() => aliasConnectInput({ ...input(), ...bad })).toThrow();
    }
    expect(() => aliasConnectInput(null)).toThrow();
  });
});

describe('connectAliasAccount', () => {
  it('sends the settings on stdin, with the key named as secret and never in an argument or log', async () => {
    const { deps, calls, log } = fake();
    expect(await connectAliasAccount(deps, input({ domain: 'example.com' }))).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        script: 'addon.sh',
        args: ['connect', 'email-alias', '--instance', 'home', '--json'],
        input: { service: 'simplelogin', url: 'https://app.simplelogin.io', api_key: KEY, domain: 'example.com' },
        secretKeys: ['api_key'],
      },
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(KEY);
  });

  it('replaces with --force', async () => {
    const { deps, calls } = fake({ stored: HOME });
    await connectAliasAccount(deps, input({ replace: true }));
    expect(calls[0]!.args).toContain('--force');
  });

  it('turns the add-on on after the first account passed, and not after a refused key', async () => {
    const first = fake({ on: false });
    expect(await connectAliasAccount(first.deps, input())).toEqual({ ok: true });
    expect(first.calls.map((c) => c.args[0] ?? c.script)).toEqual(['connect', 'enable']);

    const refused = fake({ on: false, replies: { connect: error('login_refused') } });
    expect(await connectAliasAccount(refused.deps, input())).toMatchObject({ ok: false, reason: 'login_refused', saved: false });
    expect(refused.calls).toHaveLength(1);
  });

  it('takes a new account out again when the add-on didn’t turn on', async () => {
    const { deps, calls } = fake({ on: false, enable: error('command_failed', 'no', 'start') });
    expect(await connectAliasAccount(deps, input())).toMatchObject({ ok: false, reason: 'failed', saved: false });
    expect(calls.at(-1)!.args).toEqual(['disconnect', 'email-alias', '--instance', 'home', '--json']);
  });

  it('checks the store when taking the account out failed: still there, or removed before the reload failed', async () => {
    const options = { on: false, enable: error('command_failed'), replies: { disconnect: error('command_failed', '', 'reload') } };
    const kept = fake({ ...options, storeOnConnect: true });
    expect(await connectAliasAccount(kept.deps, input())).toMatchObject({ ok: false, saved: true });
    expect(await connectAliasAccount(fake(options).deps, input())).toMatchObject({ ok: false, saved: false });
  });

  it('keeps an account that was there before when the add-on didn’t turn on', async () => {
    const { deps, calls } = fake({ on: false, stored: HOME, enable: error('command_failed') });
    expect(await connectAliasAccount(deps, input({ replace: true }))).toMatchObject({ ok: false, saved: true });
    expect(calls.some((c) => c.args[0] === 'disconnect')).toBe(false);
  });

  it('says the account was saved when only the reload failed', async () => {
    const { deps } = fake({ storeOnConnect: true, replies: { connect: error('command_failed', 'reload', 'reload') } });
    expect(await connectAliasAccount(deps, input())).toMatchObject({ ok: false, reason: 'failed', saved: true });
  });

  it('looks in the store when the script stopped without a result', async () => {
    const connect: AddonScriptOutcome = { kind: 'exited', code: 124, logTail: [], lines: [] };
    expect(await connectAliasAccount(fake({ storeOnConnect: true, replies: { connect } }).deps, input())).toMatchObject({ saved: true });
    expect(await connectAliasAccount(fake({ replies: { connect } }).deps, input())).toMatchObject({ saved: false });
  });

  it.each([
    ['login_refused', /refused the API key/],
    ['server_unreachable', /No answer from SimpleLogin/],
    ['timeout', /took too long/],
    ['exists', /already connected/],
    ['service_error', /^stack says$/],
    ['bad_input', /^stack says$/],
  ])('words %s', async (code, line) => {
    const { deps } = fake({ replies: { connect: error(code, 'stack says') } });
    const result = await connectAliasAccount(deps, input());
    expect(result).toMatchObject({ ok: false, reason: code, message: expect.stringMatching(line) });
  });
});

describe('disconnectAliasAccount', () => {
  it('counts an account that’s already gone as done, and throws for anything else', async () => {
    await expect(disconnectAliasAccount(fake({ replies: { disconnect: error('not_found') } }).deps, 'home')).resolves.toBeUndefined();
    await expect(disconnectAliasAccount(fake({ replies: { disconnect: error('command_failed') } }).deps, 'home')).rejects.toThrow();
    await expect(disconnectAliasAccount(fake().deps, '--json')).rejects.toThrow();
  });
});

describe('listAliases and changeAlias', () => {
  it('lists the rows, drops ones without the expected fields, and logs a count only', async () => {
    const { deps, calls, log } = fake({ replies: { list: done({ aliases: [ROW, { id: 8 }] }) } });
    expect(await listAliases(deps, 'home')).toEqual([ROW]);
    expect(calls[0]).toMatchObject({ script: 'alias.sh', args: ['list', '--slug', 'home', '--json'] });
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain(ROW.address);
    expect(logged).not.toContain(ROW.origin);
  });

  it('throws for a done line without a list', async () => {
    await expect(listAliases(fake().deps, 'home')).rejects.toThrow('no alias list');
  });

  it('names the service in a refused list', async () => {
    const { deps } = fake({ stored: HOME, replies: { list: error('login_refused') } });
    await expect(listAliases(deps, 'home')).rejects.toThrow('SimpleLogin refused the API key');
  });

  it.each(['enable', 'disable', 'delete'] as const)('runs %s by id', async (action) => {
    const { deps, calls } = fake();
    await changeAlias(deps, 'home', '7', action);
    expect(calls[0]!.args).toEqual([action, '--slug', 'home', '--id', '7', '--json']);
  });

  it('refuses an id that reads as an option and an unknown action, before running anything', async () => {
    const { deps, calls } = fake();
    await expect(changeAlias(deps, 'home', '--json', 'disable')).rejects.toThrow();
    await expect(changeAlias(deps, 'home', '7', 'connect')).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('says to refresh when the alias is gone', async () => {
    const { deps } = fake({ replies: { disable: error('not_found') } });
    await expect(changeAlias(deps, 'home', '7', 'disable')).rejects.toThrow('no longer on the service');
  });
});
