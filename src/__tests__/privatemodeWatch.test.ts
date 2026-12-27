import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { publicKeyOf, publishedBody, sealEnvelope } from '../../scripts/confidential/catalogPublishing';
import { errorLine, threeTries, watchResult } from '../../scripts/confidential/privatemodeWatch';

const FIXTURES = path.resolve(__dirname, '../main/services/inference/confidential/privatemode/__tests__/fixtures');
const fixture = (name: string): Buffer => readFileSync(path.join(FIXTURES, name));
const newKey = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const key = newKey();
const keys = [publicKeyOf(key)];
type Source = { providers: { id: string }[] };
const source = JSON.parse(readFileSync(path.resolve(__dirname, '../../resources/confidential/dev-catalog.json'), 'utf8')) as Source;
const seal = (catalog: Source, signer = key): Buffer => Buffer.from(sealEnvelope(publishedBody(catalog, '2026-12-23T00:00:00Z'), signer));
const published = seal(source);

describe('watchResult', () => {
  it('passes a manifest the published catalog pins', () => {
    expect(watchResult(fixture('manifest.json'), published, keys)).toEqual({ ok: true, title: 'Privatemode reviewed' });
  });

  it('fails for an unreviewed release, saying whether apps still use it', () => {
    expect(watchResult(fixture('manifest-new-code.json'), published, keys)).toEqual({ ok: false, title: 'Privatemode: level B, release not reviewed' });
    expect(watchResult(fixture('manifest-new-hardware.json'), published, keys)).toEqual({
      ok: false,
      title: 'Privatemode: refused, hardware settings not reviewed',
    });
  });

  it('fails for a catalog no pinned key signed, or that isn’t one', () => {
    const failed = { ok: false, title: 'Published catalog failed its signature check' };
    expect(watchResult(fixture('manifest.json'), seal(source, newKey()), keys)).toEqual(failed);
    expect(watchResult(fixture('manifest.json'), Buffer.from('<html>'), keys)).toEqual(failed);
  });

  it('passes when the published catalog has withdrawn Privatemode', () => {
    const without = { ...source, providers: source.providers.filter((p) => p.id !== 'privatemode') };
    expect(watchResult(fixture('manifest.json'), seal(without), keys)).toEqual({ ok: true, title: 'Privatemode is withdrawn from the published catalog' });
  });
});

describe('errorLine', () => {
  // GitHub drops an annotation with no message, and cuts a title at a comma.
  it('puts the reason in the message', () => {
    expect(errorLine('Privatemode: level B, release not reviewed')).toBe('::error title=Privatemode watch::Privatemode: level B, release not reviewed');
  });
});

describe('threeTries', () => {
  const wait = async (): Promise<void> => undefined;

  it('tries a failed or missing download three times', async () => {
    const flaky = vi.fn<() => Promise<Uint8Array | null>>().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(null).mockResolvedValueOnce(Buffer.from('x'));
    expect(await threeTries(flaky, wait)).toEqual(Buffer.from('x'));
    const down = vi.fn<() => Promise<Uint8Array | null>>().mockRejectedValue(new Error('down'));
    expect(await threeTries(down, wait)).toBeNull();
    expect(down).toHaveBeenCalledTimes(3);
  });
});
