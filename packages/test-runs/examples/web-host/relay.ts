/** The relay both sides connect to. Run with `bun relay.ts`; it forwards messages and stores nothing. */
import { createRelay } from '@boundaryapp/test-runs/relay';
import { RELAY_PORT, ROOM, TOKEN } from './host';

const relay = createRelay({ port: RELAY_PORT, roomTokenValid: (room, token) => room === ROOM && token === TOKEN });
console.log(`Relay listening on ${relay.url}`);
