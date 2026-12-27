import { describe, expect, it } from 'vitest';
import type { CatalogOffer, CatalogProvider, ConfidentialCatalog } from '../../../../../shared/types/confidential';
import { effectiveCatalog } from '../effectiveCatalog';

const OLD = '2026-12-01T00:00:00Z';
const NEW = '2026-12-02T00:00:00Z';

function offer(providerModelId: string, inputPerM = 1): CatalogOffer {
  return { providerModelId, precision: 'fp8', contextLength: 1000, inputTypes: ['text'], price: { inputPerM, cachedInputPerM: null, outputPerM: 2 } };
}

function provider(id: string, over: Partial<CatalogProvider> = {}): CatalogProvider {
  return { id, name: id, level: 'B', levelReason: `${id} reason`, keyUrl: 'https://example.com', billing: 'Prepaid', offers: { qwen: offer(`${id}-qwen`) }, ...over };
}

function catalog(publishedAt: string, providers: CatalogProvider[], models = [{ id: 'qwen', name: 'Qwen' }]): ConfidentialCatalog {
  return { format: 1, publishedAt, models, providers };
}

const find = (result: ConfidentialCatalog, id: string) => result.providers.find((p) => p.id === id);

describe('effectiveCatalog', () => {
  it('keeps the bundled catalog when nothing is published, or it is not newer', () => {
    const bundled = catalog(NEW, [provider('near')]);
    expect(effectiveCatalog(bundled, null)).toBe(bundled);
    expect(effectiveCatalog(bundled, catalog(NEW, []))).toBe(bundled);
    expect(effectiveCatalog(bundled, catalog(OLD, []))).toBe(bundled);
  });

  it('compares dates as times, not text', () => {
    const bundled = catalog('2026-12-02T01:00:00+02:00', [provider('near')]);
    expect(effectiveCatalog(bundled, catalog('2026-12-02T00:00:00Z', [])).providers).toEqual([]);
  });

  it('caps a published level at the bundled one and shows the bundled reason', () => {
    const result = effectiveCatalog(
      catalog(OLD, [provider('tinfoil', { level: 'B', levelReason: 'hardware only' })]),
      catalog(NEW, [provider('tinfoil', { level: 'A', levelReason: 'code checked too' })])
    );
    expect(find(result, 'tinfoil')).toMatchObject({ level: 'B', levelReason: 'hardware only' });
  });

  it('takes a published level below the bundled one with its reason', () => {
    const result = effectiveCatalog(
      catalog(OLD, [provider('near', { level: 'A', levelReason: 'checked' })]),
      catalog(NEW, [provider('near', { level: 'C', levelReason: 'broken' })])
    );
    expect(find(result, 'near')).toMatchObject({ level: 'C', levelReason: 'broken' });
  });

  it('takes pins, prices, promos, offers and models from the published catalog', () => {
    const published = provider('privatemode', {
      manifestSha256: ['b'.repeat(64)],
      hardwareSha256: ['c'.repeat(64)],
      offers: {
        qwen: { ...offer('pm-qwen', 9), promo: { price: { inputPerM: 3 }, until: '2027-01-01T00:00:00Z' } },
        glm: offer('pm-glm'),
      },
    });
    const models = [
      { id: 'qwen', name: 'Qwen 4' },
      { id: 'glm', name: 'GLM' },
    ];
    const result = effectiveCatalog(catalog(OLD, [provider('privatemode', { manifestSha256: ['a'.repeat(64)] })]), catalog(NEW, [published], models));
    expect(result).toEqual(catalog(NEW, [published], models));
  });

  it('drops a pin the published catalog no longer has', () => {
    const result = effectiveCatalog(
      catalog(OLD, [provider('privatemode', { manifestSha256: ['a'.repeat(64)], hardwareSha256: ['b'.repeat(64)] })]),
      catalog(NEW, [provider('privatemode')])
    );
    expect(find(result, 'privatemode')).not.toHaveProperty('manifestSha256');
    expect(find(result, 'privatemode')).not.toHaveProperty('hardwareSha256');
  });

  it('ignores a published provider the build does not list', () => {
    const result = effectiveCatalog(catalog(OLD, [provider('near')]), catalog(NEW, [provider('newcomer'), provider('near')]));
    expect(result.providers.map((p) => p.id)).toEqual(['near']);
  });

  it('leaves out a real provider the published catalog omits', () => {
    const result = effectiveCatalog(catalog(OLD, [provider('near'), provider('prem')]), catalog(NEW, [provider('prem')]));
    expect(result.providers.map((p) => p.id)).toEqual(['prem']);
  });

  it('keeps the stand-ins and their models from the bundled catalog', () => {
    const models = [
      { id: 'qwen', name: 'Qwen' },
      { id: 'phi', name: 'Phi' },
      { id: 'unused', name: 'Unused' },
    ];
    const chutes = provider('chutes', { offers: { phi: offer('chutes-phi') } });
    const bundled = catalog(OLD, [chutes, provider('near')], models);
    const published = catalog(NEW, [provider('near'), provider('chutes', { level: 'C', levelReason: 'published' })]);
    const result = effectiveCatalog(bundled, published);
    expect(result.providers.map((p) => p.id)).toEqual(['chutes', 'near']);
    expect(find(result, 'chutes')).toEqual(chutes);
    expect(result.models.map((m) => m.id)).toEqual(['qwen', 'phi']);
  });
});
