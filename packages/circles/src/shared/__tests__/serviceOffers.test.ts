import { describe, expect, it } from 'vitest';
import { parseServiceForward, serviceIdOf, parseServiceOffer, serviceCredential, serviceKindOf, TWENTY_FORWARD, twentyServiceId, twentySlugOf } from '../serviceOffers';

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
    ['a kind that isn’t an add-on id', { ...offer, kind: 'Vikunja' }],
    ['a kind that isn’t a string', { ...offer, kind: 7 }],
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
    expect(twentySlugOf('twenty.acme.eu')).toBe('acme.eu');
    expect(twentySlugOf('twenty.')).toBeNull();
    expect(twentySlugOf('twenty')).toBeNull();
    expect(twentySlugOf('actual.home')).toBeNull();
  });

  it('use member keys for this Mac’s Twenty and the workspace’s own keys for a hosted one', () => {
    expect(serviceCredential('twenty.main')).toBe('member');
    expect(serviceCredential('twenty.acme')).toBe('instance');
  });

  it('is member keys for a hosted workspace the lookup says Boundary can mint keys in', () => {
    const mints = (service: string) => service === 'twenty.acme';
    expect(serviceCredential('twenty.acme', mints)).toBe('member');
    expect(serviceCredential('twenty.beta', mints)).toBe('instance');
    expect(serviceCredential('twenty.main', () => false)).toBe('member');
  });
});

describe('parseServiceForward', () => {
  // Actual's `share.forward` in the stack's v0.3.20 manifest, as `addon.sh list --json` gives it.
  const actual = {
    methods: ['POST', 'GET', 'DELETE'],
    path: '',
    query: [] as string[],
    headers: { request: ['Mcp-Session-Id'], response: ['Mcp-Session-Id'] },
  };

  it('reads the stack’s rules with header names in lower case', () => {
    expect(parseServiceForward(actual)).toEqual({ ...actual, headers: { request: ['mcp-session-id'], response: ['mcp-session-id'] } });
    expect(parseServiceForward(TWENTY_FORWARD)).toEqual(TWENTY_FORWARD);
  });

  it.each([
    ['no POST', { ...actual, methods: ['GET'] }],
    ['an unknown method', { ...actual, methods: ['POST', 'PUT'] }],
    ['a method twice', { ...actual, methods: ['POST', 'POST'] }],
    ['a .. segment', { ...actual, path: '/a/../b' }],
    ['a path not from /', { ...actual, path: 'stream' }],
    ['a bad query name', { ...actual, query: ['a b'] }],
    ['a bad header name', { ...actual, headers: { request: ['a b'], response: [] } }],
    ['no headers', { ...actual, headers: undefined }],
  ])('refuses rules with %s', (_name, rules) => {
    expect(parseServiceForward(rules)).toBeNull();
  });

  it('never passes a header the gateway or listener sets itself', () => {
    const rules = parseServiceForward({ ...actual, headers: { request: ['Authorization', 'Cookie', 'X-Ok'], response: ['Set-Cookie'] } });
    expect(rules?.headers).toEqual({ request: ['x-ok'], response: [] });
  });
});

describe('an offer’s forward rules', () => {
  it('are kept when valid and left out when not, without refusing the offer', () => {
    expect(parseServiceOffer({ ...offer, forward: TWENTY_FORWARD })?.forward).toEqual(TWENTY_FORWARD);
    const bad = parseServiceOffer({ ...offer, forward: { methods: ['GET'] } });
    expect(bad).not.toBeNull();
    expect(bad).not.toHaveProperty('forward');
  });
});

describe('Actual service ids and offers (actual sharing phase C)', () => {
  it('map an Actual budget slug to `actual.<slug>` and back', () => {
    expect(serviceIdOf('actual', 'home')).toBe('actual.home');
    expect(serviceKindOf('actual.home')).toEqual({ kind: 'actual', slug: 'home' });
    expect(serviceKindOf('twenty.acme')).toEqual({ kind: 'twenty', slug: 'acme' });
    expect(serviceKindOf('actual.')).toBeNull();
    expect(twentySlugOf('actual.home')).toBeNull();
  });

  it('reads an Actual offer, which always uses the budget’s own keys', () => {
    const actual = { ...offer, kind: 'actual', name: 'Actual (home)', credential: 'instance' };
    expect(parseServiceOffer(actual)).toEqual(actual);
    expect(serviceCredential('actual.home')).toBe('instance');
  });

});

describe('service ids for any add-on (ADR 0076 §1)', () => {
  it('names an instance of any add-on `<add-on>.<slug>` and parses it back', () => {
    expect(serviceIdOf('vikunja', 'main')).toBe('vikunja.main');
    expect(serviceKindOf('vikunja.main')).toEqual({ kind: 'vikunja', slug: 'main' });
    expect(serviceKindOf('my-addon.a.b')).toEqual({ kind: 'my-addon', slug: 'a.b' });
  });

  it.each(['.x', 'x.', 'X.y', '1x.y', 'x', ''])('refuses %j', (service) => {
    expect(serviceKindOf(service)).toBeNull();
  });

  it('keeps an offer of any add-on kind; the member’s side decides whether it can use it', () => {
    expect(parseServiceOffer({ ...offer, kind: 'vikunja' })).toEqual({ ...offer, kind: 'vikunja', credential: 'member' });
  });

  it('refuses a kind longer than an add-on id', () => {
    expect(parseServiceOffer({ ...offer, kind: 'x'.repeat(65) })).toBeNull();
  });
});
