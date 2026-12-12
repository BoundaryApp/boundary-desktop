import { describe, expect, it } from 'vitest';
import {
  PROVIDER_CATALOG,
  catalogEntry,
  catalogEntryForSlot,
  catalogProblems,
  catalogSlotId,
  confidentialMarker,
  type CatalogEntry,
} from '../providerCatalog';

const base = PROVIDER_CATALOG[0];

function variant(patch: Partial<CatalogEntry>): CatalogEntry {
  return { ...base, ...patch };
}

describe('providerCatalog', () => {
  it('ships a valid catalog', () => {
    expect(catalogProblems(PROVIDER_CATALOG)).toEqual([]);
  });

  it('has an untried Hugging Face entry', () => {
    const entry = catalogEntry('huggingface');
    expect(entry?.connection.baseUrl).toMatch(/^https:\/\//);
    expect(entry?.verified).toBeUndefined();
  });

  it('has a Venice entry that hides its E2EE models', () => {
    const entry = catalogEntry('venice');
    expect(entry?.connection.baseUrl).toBe('https://api.venice.ai/api/v1');
    expect(entry?.connection.confidentialFlag).toBe('model_spec.capabilities.supportsE2EE');
    expect(entry?.verified).toBeUndefined();
  });

  it('rejects a confidentialFlag that is not a dot path', () => {
    for (const confidentialFlag of ['', 'a..b', '.a', 'a.']) {
      expect(catalogProblems([variant({ connection: { ...base.connection, confidentialFlag } })])).toEqual(
        expect.arrayContaining([expect.stringContaining('confidentialFlag')]),
      );
    }
  });

  it('has a NEAR AI Cloud entry that hides the models NEAR runs in its TEEs', () => {
    const entry = catalogEntry('near');
    expect(entry?.connection.baseUrl).toBe('https://cloud-api.near.ai/v1');
    expect(entry?.connection.confidentialFlag).toBe('owned_by');
    expect(entry?.connection.confidentialValue).toBe('nearai');
    expect(entry?.verified).toBeUndefined();
  });

  it('rejects a confidentialValue without a confidentialFlag', () => {
    const bad = variant({ connection: { ...base.connection, confidentialValue: 'nearai' } });
    expect(catalogProblems([bad]).join('\n')).toContain('confidentialValue needs a confidentialFlag');
  });

  it('gives the hide rule for an entry', () => {
    expect(confidentialMarker(catalogEntry('venice'))).toEqual({ path: 'model_spec.capabilities.supportsE2EE' });
    expect(confidentialMarker(catalogEntry('near'))).toEqual({ path: 'owned_by', value: 'nearai' });
    expect(confidentialMarker(catalogEntry('huggingface'))).toBeUndefined();
    expect(confidentialMarker(undefined)).toBeUndefined();
  });

  it('reports a duplicate id', () => {
    expect(catalogProblems([base, variant({ apiKey: { ...base.apiKey, envName: 'OTHER_KEY' } })])).toEqual(
      expect.arrayContaining([expect.stringContaining('duplicate id')]),
    );
  });

  it('reports an id that does not match the pattern', () => {
    const bad = variant({ id: 'Bad_Id' as CatalogEntry['id'] });
    expect(catalogProblems([bad]).join('\n')).toContain('invalid id');
  });

  it.each([
    ['baseUrl', variant({ connection: { ...base.connection, baseUrl: 'http://example.com/v1' } })],
    ['signup.url', variant({ signup: { ...base.signup, url: 'http://example.com/join' } })],
    ['apiKey.pageUrl', variant({ apiKey: { ...base.apiKey, pageUrl: 'ftp://example.com/keys' } })],
  ])('reports a non-https %s', (name, entry) => {
    expect(catalogProblems([entry]).join('\n')).toContain(`${name} must be an https URL`);
  });

  it('reports a duplicate envName', () => {
    const second = variant({ id: 'other' as CatalogEntry['id'] });
    expect(catalogProblems([base, second]).join('\n')).toContain('duplicate envName');
  });

  it('reports a malformed envName', () => {
    const entry = variant({ apiKey: { ...base.apiKey, envName: 'hf-token' } });
    expect(catalogProblems([entry]).join('\n')).toContain('invalid envName');
  });

  it('reports an authScheme other than bearer', () => {
    const entry = variant({ connection: { ...base.connection, authScheme: 'basic' as 'bearer' } });
    expect(catalogProblems([entry]).join('\n')).toContain('authScheme must be bearer');
  });

  it('reports extraHeaders on the connection', () => {
    const entry = variant({
      connection: { ...base.connection, extraHeaders: { 'X-Test': '1' } } as CatalogEntry['connection'],
    });
    expect(catalogProblems([entry]).join('\n')).toContain('extraHeaders');
  });

  it('maps ids to slot ids and back', () => {
    expect(catalogSlotId('huggingface')).toBe('provider:huggingface');
    expect(catalogEntryForSlot('provider:huggingface')?.id).toBe('huggingface');
    expect(catalogEntryForSlot('provider:nope')).toBeUndefined();
    expect(catalogEntryForSlot('local')).toBeUndefined();
    expect(catalogEntryForSlot('provider:__proto__')).toBeUndefined();
  });

  it('does not reach Object.prototype through catalogEntry', () => {
    expect(catalogEntry('__proto__')).toBeUndefined();
    expect(catalogEntry('constructor')).toBeUndefined();
  });
});
