import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  catalogChanges,
  compareManifests,
  pinStatus,
  privateKeyPem,
  publicKeyOf,
  publishedBody,
  sameContent,
  sealEnvelope,
  withdrawn,
} from '../../scripts/confidential/catalogPublishing';
import { publishCatalog, publishOptions, type PublishDeps } from '../../scripts/confidential/publishCatalog';
import { parseCatalog } from '../main/services/inference/confidential/catalog';
import { openEnvelope } from '../main/services/inference/confidential/catalogEnvelope';
import type { CatalogProvider, ConfidentialCatalog } from '../shared/types/confidential';

const SOURCE_FILE = path.resolve(__dirname, '../../resources/confidential/dev-catalog.json');
const FIXTURES = path.resolve(__dirname, '../main/services/inference/confidential/privatemode/__tests__/fixtures');
const DATE = '2026-12-23T09:00:00.000Z';

type Source = { publishedAt: string; models: { id: string; name: string; aliases?: unknown[] }[]; providers: Record<string, unknown>[] };
const source = (): Source => JSON.parse(readFileSync(SOURCE_FILE, 'utf8')) as Source;
const fixture = (name: string): Buffer => readFileSync(path.join(FIXTURES, name));
const json = (name: string): unknown => JSON.parse(fixture(name).toString('utf8'));

/** A throwaway pair. */
function keyPair(): { pem: string; publicPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function opened(file: Uint8Array | string, keys: string[]): ConfidentialCatalog {
  const result = openEnvelope(typeof file === 'string' ? Buffer.from(file) : file, keys);
  if (result.ok === false) throw new Error(result.status);
  const parsed = parseCatalog(JSON.parse(result.body.toString('utf8')));
  if (parsed.ok === false) throw new Error(parsed.error);
  return parsed.catalog;
}

describe('catalog publishing', () => {
  it('seals an envelope that opens with its key and no other', () => {
    const key = keyPair();
    const body = publishedBody(source(), DATE);
    const file = Buffer.from(sealEnvelope(body, key.pem));
    expect(openEnvelope(file, [key.publicPem])).toEqual({ ok: true, body });
    expect(openEnvelope(file, [keyPair().publicPem])).toEqual({ ok: false, status: 'bad-signature' });
    expect(publicKeyOf(key.pem)).toBe(key.publicPem);
  });

  it('reads a private key as PEM or as its one-line base64', () => {
    const { pem } = keyPair();
    const line = pem.replace(/-----[^-]+-----|\s/g, '');
    expect(privateKeyPem(` ${line}\n`)).toBe(pem);
    expect(privateKeyPem(pem)).toBe(pem);
    expect(() => privateKeyPem('nonsense')).toThrow('That isn’t an Ed25519 private key.');
  });

  it('leaves out the stand-ins and the models only they use', () => {
    const raw = source();
    raw.models.push({ id: 'phi', name: 'Phi' });
    const chutes = raw.providers.find((p) => p.id === 'chutes') as { offers: Record<string, unknown> };
    chutes.offers.phi = chutes.offers.qwen;
    const body = JSON.parse(publishedBody(raw, DATE).toString('utf8')) as ConfidentialCatalog;
    expect(body.publishedAt).toBe(DATE);
    expect(body.providers.map((p) => p.id)).toEqual(['prem', 'near', 'venice', 'tinfoil', 'privatemode']);
    expect(body.models.map((m) => m.id)).toEqual(['qwen', 'dsflash', 'glmflash']);
  });

  it('refuses a catalog with anything the app would drop or not read', () => {
    const malformedPin = source();
    malformedPin.providers.find((p) => p.id === 'privatemode')!.manifestSha256 = ['ABC'];
    expect(() => publishedBody(malformedPin, DATE)).toThrow(/privatemode: manifestSha256 must be/);
    const typo = source();
    typo.providers.find((p) => p.id === 'privatemode')!.hardwareSha265 = ['a'.repeat(64)];
    expect(() => publishedBody(typo, DATE)).toThrow(/providers\.privatemode\.hardwareSha265/);
    const model = source();
    model.models.push({ id: 'nameless' } as never);
    expect(() => publishedBody(model, DATE)).toThrow(/models/);
  });

  it('publishes aliases, and refuses one the app would ignore', () => {
    const key = keyPair();
    const file = sealEnvelope(publishedBody(source(), DATE), key.pem);
    expect(opened(file, [key.publicPem]).models).toEqual(source().models);
    const shared = source();
    shared.models[1]!.aliases = [...shared.models[1]!.aliases!, shared.models[0]!.aliases![0]];
    expect(() => publishedBody(shared, DATE)).toThrow(/models\.qwen\.aliases/);
  });

  it('gives no alias to the September DeepSeek build, whose weights the confidential offers don’t serve', () => {
    const aliases = source().models.flatMap((model) => model.aliases ?? []);
    expect(aliases).toContain('deepseek/deepseek-v4.1-flash-1017');
    expect(aliases).not.toContain('deepseek/deepseek-v4.1-flash');
    expect(aliases).not.toContain('deepseek-ai/DeepSeek-V4.1-Flash');
    // Variants and moving names would add a second pill for one account, or change weights later.
    for (const alias of aliases) expect(alias).not.toMatch(/:(free|batch|tee|latest)$|latest$|abliterated|uncensored/i);
  });

  const parsed = (): ConfidentialCatalog => {
    const result = parseCatalog(JSON.parse(publishedBody(source(), DATE).toString('utf8')));
    if (result.ok === false) throw new Error(result.error);
    return result.catalog;
  };
  const change = (id: string, over: Partial<CatalogProvider>): ConfidentialCatalog => {
    const catalog = parsed();
    return { ...catalog, providers: catalog.providers.map((p) => (p.id === id ? { ...p, ...over } : p)) };
  };

  it('names a provider the next catalog lacks', () => {
    const next = parsed();
    expect(withdrawn(parsed(), next)).toEqual([]);
    expect(withdrawn(parsed(), { ...next, providers: next.providers.filter((p) => p.id !== 'prem') })).toEqual(['prem']);
  });

  it('compares content without the date', () => {
    expect(sameContent(parsed(), { ...parsed(), publishedAt: '2027-01-01T00:00:00Z' })).toBe(true);
    expect(sameContent(parsed(), change('near', { level: 'C' }))).toBe(false);
  });

  it('describes each changed value by provider', () => {
    expect(catalogChanges(parsed(), change('near', { level: 'C' }))).toEqual([{ path: 'providers.near.level', from: 'B', to: 'C' }]);
  });

  it('lists changed hardware settings, and none for a code-only release', () => {
    const base = json('manifest.json');
    expect(compareManifests(base, json('manifest-new-hardware.json'))).toEqual({
      hardware: [{ path: 'snp.0.GuestPolicy.Debug', from: false, to: true }],
      workloadsAdded: [],
      workloadsRemoved: [],
    });
    expect(compareManifests(base, json('manifest-new-code.json')).hardware).toEqual([]);
    expect(() => compareManifests(base, {})).toThrow('hardware settings');
  });

  it('compares workloads without their namespace', () => {
    const base = json('manifest.json') as { Policies: Record<string, { WorkloadSecretID: string }> };
    const moved = JSON.parse(JSON.stringify(base).replaceAll('continuum-8bdb2a', 'continuum-000000')) as typeof base;
    expect(compareManifests(base, moved)).toEqual({ hardware: [], workloadsAdded: [], workloadsRemoved: [] });
    moved.Policies.extra = { WorkloadSecretID: 'apps/v1/Deployment/continuum-000000/workload-new' };
    const [gone] = Object.entries(moved.Policies).find(([, policy]) => policy.WorkloadSecretID.endsWith('/unstructured-api'))!;
    delete moved.Policies[gone];
    expect(compareManifests(base, moved)).toMatchObject({
      workloadsAdded: ['apps/v1/Deployment/workload-new'],
      workloadsRemoved: ['apps/v1/Deployment/unstructured-api'],
    });
  });

  it('says how the app would treat each manifest', () => {
    const provider = parsed().providers.find((p) => p.id === 'privatemode')!;
    expect(pinStatus(fixture('manifest.json'), provider)).toBe('reviewed');
    expect(pinStatus(fixture('manifest-new-code.json'), provider)).toBe('level B');
    expect(pinStatus(fixture('manifest-new-hardware.json'), provider)).toBe('refused');
    expect(pinStatus(Buffer.from('<html>'), provider)).toBe('refused');
  });
});

describe('publishCatalog', () => {
  const key = keyPair();
  let root: string;
  let out: string;
  let keyFile: string;
  const catalogFile = (): string => path.join(root, 'resources/confidential/dev-catalog.json');
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8' });
  const edit = (change: (raw: Source) => void): void => {
    const raw = JSON.parse(readFileSync(catalogFile(), 'utf8')) as Source;
    change(raw);
    writeFileSync(catalogFile(), `${JSON.stringify(raw, null, 2)}\n`);
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'catalog-publish-'));
    out = path.join(root, 'out');
    keyFile = path.join(root, 'key.pem');
    mkdirSync(path.dirname(catalogFile()), { recursive: true });
    writeFileSync(catalogFile(), readFileSync(SOURCE_FILE));
    writeFileSync(keyFile, key.pem);
    git('init', '-q');
    git('add', 'resources');
    git('commit', '-qm', 'base');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function deps(over: Partial<PublishDeps> = {}) {
    const lines: string[] = [];
    let live: Uint8Array | null = null;
    const made: PublishDeps = {
      download: vi.fn(async () => live),
      upload: vi.fn(async (file: string) => {
        live = readFileSync(file);
      }),
      confirm: vi.fn(async () => true),
      readKey: vi.fn(async () => key.pem),
      print: (line) => lines.push(line),
      now: () => Date.parse(DATE),
      wait: vi.fn(async () => undefined),
      ...over,
    };
    return { deps: made, lines, live: () => live, setLive: (file: Uint8Array | null) => (live = file) };
  }
  const run = (args: string[], made: PublishDeps, publicKeys = [key.publicPem]) => publishCatalog(root, publishOptions(args), publicKeys, made);
  const publishTo = (args: string[] = [], made = deps().deps) => run(['--out', out, '--key-file', keyFile, ...args], made, []);
  const outFile = (): Buffer => readFileSync(path.join(out, 'confidential-catalog.json'));

  it('writes a file that opens with the throwaway key, and touches neither the release nor the catalog', async () => {
    const { deps: made } = deps();
    await publishTo(['--first'], made);
    expect(opened(outFile(), [key.publicPem]).publishedAt).toBe(DATE);
    expect(made.upload).not.toHaveBeenCalled();
    expect(made.download).not.toHaveBeenCalled();
    expect(made.readKey).not.toHaveBeenCalled();
    expect(git('status', '--porcelain', '--', 'resources')).toBe('');
  });

  it('refuses a missing published file without --first', async () => {
    await expect(publishTo()).rejects.toThrow('--first');
    expect(existsSync(out)).toBe(false);
  });

  it('refuses a withdrawn provider unless it is named', async () => {
    await publishTo(['--first']);
    edit((raw) => (raw.providers = raw.providers.filter((p) => p.id !== 'prem')));
    git('commit', '-qam', 'withdraw');
    const later = deps({ now: () => Date.parse(DATE) + 1000 }).deps;
    await expect(publishTo([], later)).rejects.toThrow('--withdraw prem');
    await publishTo(['--withdraw', 'prem'], later);
    expect(opened(outFile(), [key.publicPem]).providers.map((p) => p.id)).not.toContain('prem');
  });

  it('refuses uncommitted changes, except a changed publishedAt alone', async () => {
    writeFileSync(catalogFile(), readFileSync(catalogFile(), 'utf8').replace(/"publishedAt": "[^"]*"/, '"publishedAt": "2026-12-22T00:00:00Z"'));
    await publishTo(['--first']);
    edit((raw) => (raw.providers[0].level = 'B'));
    await expect(publishTo(['--first'])).rejects.toThrow('uncommitted');
    git('checkout', '-q', '--', 'resources');
    writeFileSync(path.join(root, 'resources/confidential/other.json'), '{}');
    await expect(publishTo(['--first'])).rejects.toThrow('uncommitted');
  });

  it('refuses --key-file without --out', () => {
    expect(() => publishOptions(['--key-file', keyFile])).toThrow('--out');
  });

  it('dates the catalog, uploads it and prints the commit to make', async () => {
    const { deps: made, lines, live } = deps();
    await run(['--first'], made);
    expect(opened(live()!, [key.publicPem]).publishedAt).toBe(DATE);
    expect((JSON.parse(readFileSync(catalogFile(), 'utf8')) as Source).publishedAt).toBe(DATE);
    // Only the date's own line changes, so the commit is reviewable.
    expect(git('diff', '--numstat', '--', 'resources').split('\t').slice(0, 2)).toEqual(['1', '1']);
    expect(lines.join('\n')).toContain('git commit resources/confidential/dev-catalog.json');
    expect(git('status', '--porcelain', '--', 'resources')).toContain('dev-catalog.json');
  });

  it('works again with a newer date after stopping between the upload and the commit', async () => {
    const first = deps();
    await run(['--first'], first.deps);
    const again = deps({ now: () => Date.parse(DATE) + 60_000 });
    again.setLive(first.live());
    await run([], again.deps);
    expect(opened(again.live()!, [key.publicPem]).publishedAt).toBe('2026-12-23T09:01:00.000Z');
  });

  it('refuses a date that isn’t newer than the published one', async () => {
    const first = deps();
    await run(['--first'], first.deps);
    await expect(run([], first.deps)).rejects.toThrow('clock');
  });

  it('stops before reading the key when the answer isn’t yes', async () => {
    const { deps: made } = deps({ confirm: vi.fn(async () => false) });
    await expect(run(['--first'], made)).rejects.toThrow('Stopped');
    expect(made.readKey).not.toHaveBeenCalled();
    expect(made.upload).not.toHaveBeenCalled();
    expect(git('status', '--porcelain', '--', 'resources')).toBe('');
  });

  it('refuses a key the app doesn’t pin, before changing anything', async () => {
    const { deps: made } = deps();
    await expect(run(['--first'], made, [keyPair().publicPem])).rejects.toThrow('doesn’t pin');
    await expect(run(['--first'], made, [])).rejects.toThrow('catalog:keys');
    expect(made.upload).not.toHaveBeenCalled();
    expect(git('status', '--porcelain', '--', 'resources')).toBe('');
  });

  it('fails when the download doesn’t match what was signed', async () => {
    const { deps: made } = deps({ upload: vi.fn(async () => undefined) });
    await expect(run(['--first'], made)).rejects.toThrow('doesn’t serve');
    expect(made.wait).toHaveBeenCalledTimes(12);
  });

  it('waits while GitHub still serves the old answer, or fails to answer, after an upload', async () => {
    const { deps: made, lines, live } = deps();
    vi.mocked(made.download)
      .mockResolvedValueOnce(null) // before the upload
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('github.com answered 502'))
      .mockImplementation(async () => live());
    await run(['--first'], made);
    expect(made.wait).toHaveBeenCalledTimes(2);
    expect(lines.join('\n')).toContain('Published the catalog');
  });

  it('shows what changes before asking', async () => {
    const first = deps();
    await run(['--first'], first.deps);
    edit((raw) => (raw.providers.find((p) => p.id === 'near')!.level = 'C'));
    git('commit', '-qam', 'lower near');
    const next = deps({ now: () => Date.parse(DATE) + 1000, confirm: vi.fn(async () => false) });
    next.setLive(first.live());
    await expect(run([], next.deps)).rejects.toThrow('Stopped');
    expect(next.lines).toContain('providers.near.level: "B" -> "C"');
  });

  it('asks for the spare key only with --spare', async () => {
    const { deps: made } = deps();
    await run(['--first', '--spare'], made);
    expect(made.readKey).toHaveBeenCalledExactlyOnceWith(true);
  });
});
