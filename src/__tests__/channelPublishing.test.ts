import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  channelProblems,
  channelReport,
  nextChannelFile,
  readDraft,
  resolveIndex,
  type ChannelEvidence,
} from '../../scripts/channel/channelPublishing';
import { publishChannel, publishOptions, type ChannelPublishDeps } from '../../scripts/channel/publishChannel';
import { publicKeyOf, sealEnvelope } from '../../scripts/confidential/catalogPublishing';
import { makeKeys, type KeyDeps } from '../../scripts/confidential/makeKeys';
import { openEnvelope } from '../main/signedEnvelope';
import { keyPair, n8nEntry } from '../main/services/channel/__tests__/signedChannel';
import { parseChannelFile, type ChannelFile } from '../main/services/channel/channelFile';
import type { UpdateChannel } from '../shared/types/updates';

const NOW = new Date('2026-12-28T18:00:00.500Z');
const DAY = 24 * 60 * 60 * 1000;
const DIGEST = `sha256:${'0'.repeat(64)}`;
const BOTH = ['linux/amd64', 'linux/arm64'];

function parsed(value: unknown, channel: UpdateChannel = 'beta'): ChannelFile {
  const result = parseChannelFile(value, channel);
  if (!result || result.dropped.length > 0) throw new Error('refused');
  return result.file;
}
const draft = (addons: unknown[] = [n8nEntry()], channel: UpdateChannel = 'beta') => readDraft({ channel, addons }, channel);
const file = (addons?: unknown[], published: ChannelFile | null = null, now = NOW, channel: UpdateChannel = 'beta') =>
  parsed(nextChannelFile(published, draft(addons, channel), now), channel);

describe('nextChannelFile', () => {
  it('starts at serial 1 and expires 90 days after it is issued', () => {
    const next = nextChannelFile(null, draft(), NOW);
    expect(next).toMatchObject({ schema: 1, channel: 'beta', serial: 1, issued: '2026-12-28T18:00:00Z', expires: '2027-03-28T18:00:00Z' });
    expect(next.addons).toEqual([n8nEntry()]);
  });

  it('adds one to the published serial', () => {
    expect(nextChannelFile({ ...file(), serial: 41 }, draft(), NOW).serial).toBe(42);
  });
});

describe('readDraft', () => {
  it('refuses another channel’s draft, an entry the app drops and a field it doesn’t read', () => {
    expect(() => readDraft({ channel: 'stable', addons: [] }, 'beta')).toThrow('beta');
    expect(() => readDraft({ channel: 'beta' }, 'beta')).toThrow('addons');
    expect(() => draft([{ ...n8nEntry(), summary: [] }])).toThrow('n8n 2.50.16: shape');
    expect(() => draft([{ ...n8nEntry(), note: 'https://example.com' }])).toThrow('note');
    expect(() => draft([{ ...n8nEntry(), notes: 'http://example.com' }])).toThrow('notes');
  });
});

describe('channelProblems', () => {
  const evidence = (over: Partial<ChannelEvidence> = {}): ChannelEvidence => ({
    beta: null,
    images: { [file().addons[0].ref]: { digest: DIGEST, platforms: BOTH } },
    repositories: { n8n: 'n8nio/n8n' },
    ...over,
  });
  const image = (over: object) => evidence({ images: { [file().addons[0].ref]: { digest: DIGEST, platforms: BOTH, ...over } } });

  it('accepts a certified entry', () => {
    expect(channelProblems(null, file(), evidence())).toEqual([]);
  });

  it.each([true, undefined, 'false', 0])('refuses migrates: %s', (migrates) => {
    expect(channelProblems(null, file([{ ...n8nEntry(), migrates }]), evidence())).toEqual([expect.stringContaining('migrates')]);
  });

  it('refuses a digest that isn’t the tag’s index', () => {
    expect(channelProblems(null, file(), image({ digest: `sha256:${'1'.repeat(64)}` }))).toEqual([expect.stringContaining('sha256:1')]);
    expect(channelProblems(null, file(), evidence({ images: {} }))).toEqual([expect.stringContaining('registry')]);
  });

  it.each(BOTH)('refuses an image without %s', (platform) => {
    expect(channelProblems(null, file(), image({ platforms: BOTH.filter((other) => other !== platform) }))).toEqual([
      expect.stringContaining(platform),
    ]);
  });

  it('refuses a repository other than the stack’s', () => {
    expect(channelProblems(null, file(), evidence({ repositories: { n8n: 'example/n8n' } }))).toEqual([expect.stringContaining('example/n8n')]);
    expect(channelProblems(null, file(), evidence({ repositories: {} }))).toHaveLength(1);
  });

  it('refuses the same version twice', () => {
    expect(channelProblems(null, file([n8nEntry(), n8nEntry()]), evidence())).toEqual([expect.stringContaining('twice')]);
  });

  it('refuses a stable entry that isn’t the same on beta', () => {
    const stable = file(undefined, null, NOW, 'stable');
    expect(channelProblems(null, stable, evidence({ beta: file() }))).toEqual([]);
    expect(channelProblems(null, stable, evidence())).toEqual([expect.stringContaining('beta')]);
    const reworded = file([{ ...n8nEntry(), summary: ['Other.'] }]);
    expect(channelProblems(null, stable, evidence({ beta: reworded }))).toEqual([expect.stringContaining('beta')]);
  });

  it('keeps a stable entry already published there after beta moves on', () => {
    const stable = file(undefined, null, NOW, 'stable');
    const later = file(undefined, stable, new Date(+NOW + DAY), 'stable');
    expect(channelProblems(stable, later, evidence({ beta: file([]) }))).toEqual([]);
  });

  it('refuses a date that isn’t after the published one', () => {
    expect(channelProblems(file(), file(undefined, file()), evidence())).toEqual([expect.stringContaining('clock')]);
  });
});

describe('resolveIndex', () => {
  const index = JSON.stringify({
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [
      { platform: { os: 'linux', architecture: 'amd64' } },
      { platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
      { platform: { os: 'unknown', architecture: 'unknown' } },
    ],
  });
  const digest = `sha256:${createHash('sha256').update(index).digest('hex')}`;

  it('reads the index’s own digest and platforms', async () => {
    const fetchImpl = vi.fn(async () => new Response(index));
    expect(await resolveIndex('n8nio/n8n', '2.50.16', fetchImpl)).toEqual({ digest, platforms: BOTH });
    expect(fetchImpl).toHaveBeenCalledWith('https://registry-1.docker.io/v2/n8nio/n8n/manifests/2.50.16', expect.anything());
  });

  it('gets a token when the registry asks for one', async () => {
    const calls: [string, string | null][] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const [url, authorization] = [String(input), new Headers(init?.headers).get('authorization')];
      calls.push([url, authorization]);
      if (url.startsWith('https://ghcr.io/token')) return Response.json({ token: 'pull-token' });
      if (authorization === 'Bearer pull-token') return new Response(index);
      const challenge = 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:hkuds/lightrag:pull"';
      return new Response(null, { status: 401, headers: { 'www-authenticate': challenge } });
    });
    expect((await resolveIndex('ghcr.io/hkuds/lightrag', 'v1.5.9', fetchImpl)).digest).toBe(digest);
    const manifest = 'https://ghcr.io/v2/hkuds/lightrag/manifests/v1.5.9';
    expect(calls).toEqual([
      [manifest, null],
      ['https://ghcr.io/token?service=ghcr.io&scope=repository%3Ahkuds%2Flightrag%3Apull', null],
      [manifest, 'Bearer pull-token'],
    ]);
  });

  it('refuses a single-platform manifest, a missing tag and a second refusal', async () => {
    const single = JSON.stringify({ mediaType: 'application/vnd.oci.image.manifest.v1+json', layers: [] });
    await expect(resolveIndex('n8nio/n8n', '1.0.0', async () => new Response(single))).rejects.toThrow('one platform');
    await expect(resolveIndex('n8nio/n8n', '1.0.0', async () => new Response(null, { status: 404 }))).rejects.toThrow('404');
    await expect(resolveIndex('n8nio/n8n', '1.0.0', async () => new Response(null, { status: 401 }))).rejects.toThrow('401');
  });
});

describe('channelReport', () => {
  const key = keyPair();
  const pem = key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const sealed = (value: unknown): Buffer => Buffer.from(sealEnvelope(Buffer.from(JSON.stringify(value)), pem));
  const published = sealed(nextChannelFile(null, draft(), NOW));
  const report = (bytes: Uint8Array | null, days: number, keys = [key.pem]) => channelReport('beta', bytes, keys, +NOW + days * DAY);

  it('prints the serial, the entries and the days left', () => {
    const { ok, lines } = report(published, 60);
    expect(ok).toBe(true);
    expect(lines.join('\n')).toMatch(/beta: serial 1.*\b29 days.*n8n 2\.50\.16/s);
  });

  it('fails under 21 days, once expired, and when the app would refuse any of it', () => {
    expect(report(published, 68).ok).toBe(true);
    expect(report(published, 69.1).ok).toBe(false);
    expect(report(published, 91)).toMatchObject({ ok: false, lines: [expect.stringContaining('expired')] });
    expect(report(published, 0, [keyPair().pem])).toMatchObject({ ok: false, lines: [expect.stringContaining('bad-signature')] });
    expect(report(sealed({ ...nextChannelFile(null, draft(), NOW), addons: [{}] }), 0)).toMatchObject({ ok: false });
    expect(report(Buffer.from('<html>'), 0)).toMatchObject({ ok: false, lines: [expect.stringContaining('invalid')] });
  });

  it('reports a channel with nothing published without failing', () => {
    expect(report(null, 0)).toEqual({ ok: true, lines: ['beta: nothing is published.'] });
  });
});

describe('publishChannel', () => {
  const key = keyPair();
  const pem = key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  let root: string;
  let out: string;
  let keyFile: string;
  const draftFile = (channel: UpdateChannel) => path.join(root, 'drafts', `${channel}.json`);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8' });
  const write = (channel: UpdateChannel, addons: unknown[]) => writeFileSync(draftFile(channel), JSON.stringify({ channel, addons }));

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'channel-publish-'));
    [out, keyFile] = [path.join(root, 'out'), path.join(root, 'key.pem')];
    mkdirSync(path.join(root, 'drafts'));
    write('beta', [n8nEntry()]);
    write('stable', [n8nEntry()]);
    writeFileSync(keyFile, pem);
    git('init', '-q');
    git('add', 'drafts');
    git('commit', '-qm', 'base');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function deps(over: Partial<ChannelPublishDeps> = {}) {
    const lines: string[] = [];
    const live: Partial<Record<UpdateChannel, Uint8Array>> = {};
    const made: ChannelPublishDeps = {
      download: vi.fn(async (channel: UpdateChannel) => live[channel] ?? null),
      upload: vi.fn(async (uploaded: string) => {
        live[path.basename(uploaded).replace('-channel.json', '') as UpdateChannel] = readFileSync(uploaded);
      }),
      confirm: vi.fn(async () => true),
      readKey: vi.fn(async () => pem),
      print: (line) => lines.push(line),
      now: () => +NOW,
      wait: vi.fn(async () => undefined),
      resolveIndex: vi.fn(async () => ({ digest: DIGEST, platforms: BOTH })),
      stackRepository: vi.fn(async () => 'n8nio/n8n'),
      ...over,
    };
    return { deps: made, lines, live };
  }
  const run = (args: string[], made: ChannelPublishDeps, keys: readonly string[] = [key.pem]) => publishChannel(root, publishOptions(args), keys, made);
  const opened = (bytes: Uint8Array, channel: UpdateChannel = 'beta') => {
    const envelope = openEnvelope(bytes, [key.pem]);
    if (envelope.ok === false) throw new Error(envelope.status);
    return parsed(JSON.parse(envelope.body.toString('utf8')), channel);
  };
  const drafts = ['--drafts', 'drafts'];
  const test = () => ['--out', out, '--key-file', keyFile];

  it('writes a test file that opens in the app’s parser, and never uploads', async () => {
    const { deps: made } = deps();
    write('beta', [{ ...n8nEntry(), summary: ['Not committed.'] }]);
    await run(['beta', ...drafts, '--first', ...test()], made, []);
    const written = readFileSync(path.join(out, 'beta-channel.json'));
    expect(opened(written).addons[0]).toMatchObject({ version: '2.50.16', migrates: false, summary: ['Not committed.'] });
    expect(written.toString()).not.toContain(pem.split('\n')[1]);
    for (const call of [made.upload, made.download, made.readKey]) expect(call).not.toHaveBeenCalled();
    await run(['stable', ...drafts, '--first', ...test()], made, []).catch((error: Error) => expect(error.message).toContain('beta'));
    expect(existsSync(path.join(out, 'stable-channel.json'))).toBe(false);
  });

  it('uploads the next serial, and shows what changes first', async () => {
    const { deps: made, lines, live } = deps();
    await run(['beta', ...drafts, '--first'], made);
    write('beta', []);
    git('commit', '-qam', 'withdraw');
    made.now = () => +NOW + DAY;
    await run(['beta', ...drafts], made);
    expect(opened(live.beta!)).toMatchObject({ serial: 2, addons: [] });
    expect(lines).toContainEqual(expect.stringMatching(/^Adds n8n 2\.50\.16/));
    expect(lines).toContainEqual(expect.stringMatching(/^Withdraws n8n 2\.50\.16/));
  });

  it('takes stable’s entries only once beta has them', async () => {
    const { deps: made, live } = deps();
    await expect(run(['stable', ...drafts, '--first'], made)).rejects.toThrow('beta');
    await run(['beta', ...drafts, '--first'], made);
    await run(['stable', ...drafts, '--first'], made);
    expect(opened(live.stable!, 'stable')).toMatchObject({ serial: 1, addons: [{ id: 'n8n' }] });
  });

  it('renews the published entries with new dates, whatever the draft says', async () => {
    const { deps: made, live } = deps();
    await expect(run(['beta', '--renew'], made)).rejects.toThrow('nothing to renew');
    await run(['beta', ...drafts, '--first'], made);
    const before = opened(live.beta!);
    made.now = () => +NOW + 80 * DAY;
    await run(['beta', '--renew'], made);
    expect(opened(live.beta!)).toEqual({ ...before, serial: 2, issued: '2027-03-18T18:00:00Z', expires: '2027-06-16T18:00:00Z' });
  });

  it('refuses without --first when nothing is published, and always when the published file doesn’t open', async () => {
    const { deps: made, live } = deps();
    await expect(run(['beta', ...drafts], made)).rejects.toThrow('--first');
    live.beta = Buffer.from('<html>');
    await expect(run(['beta', ...drafts, '--first'], made)).rejects.toThrow('invalid');
    expect(made.upload).not.toHaveBeenCalled();
  });

  it('refuses a draft that isn’t committed', async () => {
    write('beta', []);
    await expect(run(['beta', ...drafts, '--first'], deps().deps)).rejects.toThrow('ommit');
  });

  it('refuses every problem before asking or reading the key', async () => {
    const { deps: made } = deps({ stackRepository: async () => 'example/n8n' });
    await expect(run(['beta', ...drafts, '--first'], made)).rejects.toThrow('example/n8n');
    expect(made.confirm).not.toHaveBeenCalled();
    expect(made.readKey).not.toHaveBeenCalled();
  });

  it('stops when the answer isn’t yes, and refuses a key the app doesn’t pin', async () => {
    const no = deps({ confirm: async () => false }).deps;
    await expect(run(['beta', ...drafts, '--first'], no)).rejects.toThrow('Stopped');
    expect(no.readKey).not.toHaveBeenCalled();
    const { deps: made } = deps();
    await expect(run(['beta', ...drafts, '--first'], made, [keyPair().pem])).rejects.toThrow('doesn’t pin');
    await expect(run(['beta', ...drafts, '--first'], made, [])).rejects.toThrow('channel:keys');
    expect(made.upload).not.toHaveBeenCalled();
  });

  it('keeps the signed file when the upload fails, so its serial isn’t lost', async () => {
    const { deps: made } = deps({ upload: async () => Promise.reject(new Error('gh failed')) });
    const error = await run(['beta', ...drafts, '--first'], made).catch((reason: Error) => reason.message);
    const kept = /\S+beta-channel\.json/.exec(String(error))![0];
    expect(opened(readFileSync(kept)).serial).toBe(1);
    rmSync(path.dirname(kept), { recursive: true });
  });

  it('says how to finish an upload before starting it, in case it is cut short', async () => {
    const { deps: made, lines } = deps();
    const { upload } = made;
    let [printed, sent] = ['', ''];
    made.upload = async (uploaded) => {
      [printed, sent] = [lines.at(-1) ?? '', uploaded];
      await upload(uploaded);
    };
    await run(['beta', ...drafts, '--first'], made);
    expect(printed).toContain(`gh release upload update-feed ${sent} `);
  });

  it('names a published entry the app now drops, and won’t renew without it', async () => {
    const { deps: made, lines, live } = deps();
    const value = nextChannelFile(null, draft(), NOW);
    live.beta = Buffer.from(sealEnvelope(Buffer.from(JSON.stringify({ ...value, addons: [n8nEntry(), { id: 'gone' }] })), pem));
    made.now = () => +NOW + DAY;
    await expect(run(['beta', '--renew'], made)).rejects.toThrow('entry 2');
    await run(['beta', ...drafts], made);
    expect(lines).toContainEqual(expect.stringContaining('entry 2'));
  });

  it('fails when GitHub never serves what was signed', async () => {
    const { deps: made } = deps({ upload: vi.fn(async () => undefined) });
    await expect(run(['beta', ...drafts, '--first'], made)).rejects.toThrow('doesn’t serve');
    expect(made.wait).toHaveBeenCalledTimes(12);
  });

  it('refuses arguments that don’t go together', () => {
    for (const args of [[], ['nightly', ...drafts], ['beta'], ['beta', ...drafts, '--renew'], ['beta', '--renew', '--first'], ['beta', ...drafts, '--out', out]]) {
      expect(() => publishOptions(args)).toThrow();
    }
  });
});

describe('makeKeys', () => {
  let dir: string;
  let keysFile: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'channel-keys-'));
    keysFile = path.join(dir, 'channelKeys.ts');
    writeFileSync(keysFile, '/** Keys. */\nexport const CHANNEL_PUBLIC_KEYS: readonly string[] = [];\n');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function deps(takes = true) {
    const [lines, kept]: [string[], string[]] = [[], []];
    const made: KeyDeps = {
      stored: vi.fn(() => kept.length > 0),
      store: vi.fn((line: string) => void (takes && kept.push(line))),
      print: (line) => void lines.push(line),
    };
    return { deps: made, lines, kept };
  }
  const target = () => ({ keysFile, constant: 'CHANNEL_PUBLIC_KEYS', service: 'boundary-test-channel' });
  const pemOf = (line: string) => `-----BEGIN PRIVATE KEY-----\n${line}\n-----END PRIVATE KEY-----\n`;

  it('stores the active key, prints only the spare, once, and pins both public keys', () => {
    const { deps: made, lines, kept } = deps();
    makeKeys(target(), made);
    const printed = lines.join('\n');
    const privates = printed.match(/^MC4CAQAwBQYDK2Vw\S+$/gm)!;
    expect(privates).toHaveLength(1);
    expect(kept).toHaveLength(1);
    expect(printed).not.toContain(kept[0]);
    const source = readFileSync(keysFile, 'utf8');
    expect(source.match(/-----BEGIN PUBLIC KEY-----[^`]*-----END PUBLIC KEY-----/g)).toEqual(
      [kept[0], privates[0]].map((line) => publicKeyOf(pemOf(line)).trim())
    );
    expect(source).not.toContain('PRIVATE');
    expect(source).not.toContain(kept[0]);
    expect(source).not.toContain(privates[0]);
  });

  it('changes nothing when keys are pinned, the keychain has one, or doesn’t take one', () => {
    const before = readFileSync(keysFile, 'utf8');
    const taken = deps();
    taken.kept.push('existing');
    expect(() => makeKeys(target(), taken.deps)).toThrow('already has');
    expect(() => makeKeys(target(), deps(false).deps)).toThrow('didn’t take');
    expect(readFileSync(keysFile, 'utf8')).toBe(before);
    makeKeys(target(), deps().deps);
    const again = deps();
    expect(() => makeKeys(target(), again.deps)).toThrow('already pins');
    expect(again.deps.store).not.toHaveBeenCalled();
    expect(again.lines).toEqual([]);
  });
});
