import type { SecretStream } from 'hyperswarm';
import { describe, expect, it, vi } from 'vitest';
import { GatewayLink, linkHeaders, type LinkGateway } from '../gatewayLink';
import type { GatewaySink } from '../gatewayCommon';
import { SERVICE_LINK } from '../serviceChannel';
import type { ServiceRequest } from '../serviceGateway';

/** Two Protomux channels joined in memory: message `i` sent on one side arrives as message `i` on the other. */
const wire = vi.hoisted(() => {
  type Side = { handlers: Array<(value: unknown) => void>; opts: { onopen(): void } };
  const sides = new Map<object, Side>();
  const peerOf = new Map<object, object>();
  return { sides, peerOf };
});

vi.mock('protomux', () => ({
  default: {
    from: (connection: object) => ({
      createChannel: (opts: { onopen(): void }) => {
        const side = { handlers: [] as Array<(value: unknown) => void>, opts };
        wire.sides.set(connection, side);
        return {
          open: (): void => undefined,
          fullyOpened: async () => true,
          close: (): void => undefined,
          addMessage: ({ onmessage }: { onmessage: (value: unknown) => void }) => {
            const index = side.handlers.push(onmessage) - 1;
            return {
              send: (value: unknown) => {
                const other = wire.sides.get(wire.peerOf.get(connection)!)!;
                // A JSON round trip, as the json encoding does on the wire.
                queueMicrotask(() => other.handlers[index]!(value instanceof Object && 'data' in value ? value : JSON.parse(JSON.stringify(value))));
              },
            };
          },
        };
      },
    }),
  },
}));

function pair(gateway: LinkGateway<ServiceRequest>) {
  const a = {} as SecretStream;
  const b = {} as SecretStream;
  wire.peerOf.set(a, b);
  wire.peerOf.set(b, a);
  const idle: LinkGateway<ServiceRequest> = { handle: vi.fn(), cancel: vi.fn(), dropPeer: vi.fn() };
  const consumer = GatewayLink.attach(SERVICE_LINK, a, 'p'.repeat(64), idle)!;
  GatewayLink.attach(SERVICE_LINK, b, 'm'.repeat(64), gateway);
  return consumer;
}

const call = {
  circle: 'c'.repeat(64),
  service: 'actual.budget',
  level: 'read' as const,
  method: 'GET',
  path: '/mcp',
  accept: 'text/event-stream',
};

describe('the service link', () => {
  it('carries request headers to the provider and reply headers back', async () => {
    let got: ServiceRequest | null = null;
    const consumer = pair({
      handle: (_device, request, sink: GatewaySink) => {
        got = request;
        sink.head(200, 'text/event-stream', { 'mcp-session-id': 'back' });
        sink.end();
      },
      cancel: vi.fn(),
      dropPeer: vi.fn(),
    });
    const response = await consumer.request({ ...call, headers: { 'mcp-session-id': 'there' } });
    expect(got!.headers).toEqual({ 'mcp-session-id': 'there' });
    expect(got!.method).toBe('GET');
    expect(response.headers).toEqual({ 'mcp-session-id': 'back' });
  });

  it('reads a content type Node or fetch would refuse as octet-stream', async () => {
    const consumer = pair({
      handle: (_device, _request, sink: GatewaySink) => {
        sink.head(200, 'text/plain\u20ac');
        sink.end();
      },
      cancel: vi.fn(),
      dropPeer: vi.fn(),
    });
    expect((await consumer.request(call)).contentType).toBe('application/octet-stream');
  });

  it('leaves headers out of a head that has none, as a provider on an older build sends', async () => {
    const consumer = pair({
      handle: (_device, _request, sink: GatewaySink) => {
        sink.head(404, 'application/json');
        sink.end();
      },
      cancel: vi.fn(),
      dropPeer: vi.fn(),
    });
    const response = await consumer.request(call);
    expect(response.status).toBe(404);
    expect(response.headers).toBeUndefined();
  });
});

describe('SERVICE_LINK.parse', () => {
  const base = { id: 1, ...call };

  it('reads a request from an older consumer, which sends no headers', () => {
    expect(SERVICE_LINK.parse(base)).toEqual(base);
  });

  it('keeps well-formed headers in lower case and drops the rest', () => {
    const parsed = SERVICE_LINK.parse({
      ...base,
      headers: { 'Mcp-Session-Id': 's1', 'bad name': 'x', 'x-split': 'a\r\nb', 'x-number': 4 },
    });
    expect(parsed?.headers).toEqual({ 'mcp-session-id': 's1' });
    expect(SERVICE_LINK.parse({ ...base, headers: 'nope' })).toEqual(base);
  });

  it('describes a request by header names, never values', () => {
    const described = SERVICE_LINK.describe({ ...call, headers: { 'mcp-session-id': 'secret-session' } });
    expect(described.headers).toEqual(['mcp-session-id']);
    expect(JSON.stringify(described)).not.toContain('secret-session');
  });
});

describe('linkHeaders', () => {
  it('caps how many headers come through', () => {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`x-h${i}`, 'v']));
    expect(Object.keys(linkHeaders(many)!)).toHaveLength(16);
  });

  it('drops a value Node or fetch would refuse: control characters and anything above U+00FF', () => {
    expect(linkHeaders({ 'x-ctl': 'a\x01b', 'x-wide': 'caf\u20ac', 'x-ok': 'caf\u00e9\tz' })).toEqual({ 'x-ok': 'caf\u00e9\tz' });
  });

  it('drops a value too long to be a header', () => {
    expect(linkHeaders({ 'x-long': 'v'.repeat(5000) })).toBeUndefined();
  });
});
