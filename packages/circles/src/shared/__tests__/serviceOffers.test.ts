import { describe, expect, it } from 'vitest';
import { parseServiceOffer, serviceCredential, twentyServiceId, twentySlugOf } from '../serviceOffers';

const offer = { kind: 'twenty', name: 'Book club CRM', levels: ['read', 'write'], available: true, away: false };

describe('parseServiceOffer', () => {
  it('reads a valid offer and trims its name', () => {
    expect(parseServiceOffer({ ...offer, name: '  Book club CRM ' })).toEqual({ ...offer, credential: 'member' });
    expect(parseServiceOffer({ ...offer, levels: ['read'] })).toEqual({ ...offer, levels: ['read'], credential: 'member' });
  });

  it('reads whose key members use, with offers from before ADR 0072 on member keys', () => {
    expect(parseServiceOffer({ ...offer, credential: 'instance' })?.credential).toBe('instance');
    expect(parseServiceOffer(offer)?.credential).toBe('member');
    expect(parseServiceOffer({ ...offer, credential: 'nonsense' })?.credential).toBe('member');
  });

  it('puts levels in one order and drops repeats', () => {
    expect(parseServiceOffer({ ...offer, levels: ['write', 'read', 'read'] })?.levels).toEqual(['read', 'write']);
  });

  it.each([
    ['null', null],
    ['an array', [offer]],
    ['an unknown kind', { ...offer, kind: 'actual' }],
    ['an empty name', { ...offer, name: '  ' }],
    ['a long name', { ...offer, name: 'x'.repeat(101) }],
    ['write without read', { ...offer, levels: ['write'] }],
    ['no levels', { ...offer, levels: [] }],
    ['an unknown level', { ...offer, levels: ['read', 'admin'] }],
    ['a missing flag', { ...offer, away: undefined }],
    ['a flag that isn’t a boolean', { ...offer, available: 'yes' }],
  ])('refuses %s', (_name, value) => {
    expect(parseServiceOffer(value)).toBeNull();
  });
});

describe('Twenty service ids (ADR 0072 §1)', () => {
  it('map to and from workspace slugs', () => {
    expect(twentyServiceId('acme')).toBe('twenty.acme');
    expect(twentySlugOf('twenty.acme')).toBe('acme');
    expect(twentySlugOf('twenty.')).toBeNull();
    expect(twentySlugOf('actual.home')).toBeNull();
  });

  it('use member keys for this Mac’s Twenty and the workspace’s own keys for a hosted one', () => {
    expect(serviceCredential('twenty.main')).toBe('member');
    expect(serviceCredential('twenty.acme')).toBe('instance');
  });
});
