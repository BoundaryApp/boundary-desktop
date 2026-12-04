#!/usr/bin/env node
// Stand-in for the agent stack's HyperDHT listener (CR 0045): refuses client keys that are not
// allowed and pipes each accepted stream to a TCP connection to sshd. Used by the spike and by
// the stack-link tests.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import DHT from 'hyperdht';

/**
 * @param {{
 *   bootstrap?: { host: string; port: number }[];
 *   keyPair: { publicKey: Buffer; secretKey: Buffer };
 *   sshd: { host: string; port: number };
 *   allowed: Set<string> | 'any';
 *   onClient?: (event: 'accepted' | 'refused', clientKey: string) => void;
 * }} opts
 */
export async function startStandInListener(opts) {
  const dht = new DHT(opts.bootstrap ? { bootstrap: opts.bootstrap } : {});
  const state = { accepted: 0, refused: 0 };
  const sockets = new Set();
  const tcpSockets = new Set();
  const server = dht.createServer(
    {
      firewall: (remotePublicKey) => {
        const key = remotePublicKey.toString('hex');
        const refuse = opts.allowed !== 'any' && !opts.allowed.has(key);
        if (refuse) {
          state.refused++;
          opts.onClient?.('refused', key);
        }
        return refuse;
      },
    },
    (socket) => {
      state.accepted++;
      opts.onClient?.('accepted', socket.remotePublicKey.toString('hex'));
      const tcp = net.connect(opts.sshd.port, opts.sshd.host);
      sockets.add(socket);
      sockets.add(tcp);
      tcpSockets.add(tcp);
      const drop = () => {
        socket.destroy();
        tcp.destroy();
        sockets.delete(socket);
        sockets.delete(tcp);
        tcpSockets.delete(tcp);
      };
      socket.on('error', drop);
      tcp.on('error', drop);
      socket.on('close', drop);
      tcp.on('close', drop);
      socket.pipe(tcp);
      tcp.pipe(socket);
    }
  );
  await server.listen(opts.keyPair);
  return {
    publicKey: opts.keyPair.publicKey.toString('hex'),
    get accepted() {
      return state.accepted;
    },
    get refused() {
      return state.refused;
    },
    /** Test hook: ends the TCP side of every open connection, as sshd going away would. */
    endSshdSides() {
      for (const tcp of tcpSockets) tcp.end();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await server.close();
      await dht.destroy();
    },
  };
}

function parseArgs(argv) {
  const args = { sshd: null, keyFile: null, allow: new Set(), any: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--sshd') args.sshd = argv[++i];
    else if (arg === '--key-file') args.keyFile = argv[++i];
    else if (arg === '--allow') args.allow.add(String(argv[++i]).toLowerCase());
    else if (arg === '--allow-any') args.any = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!args.sshd || !args.keyFile) throw new Error('Usage: stack-link-listener.mjs --sshd host:port --key-file <path> [--allow <hex>]... [--allow-any]');
  const split = args.sshd.lastIndexOf(':');
  args.sshdAddress = { host: args.sshd.slice(0, split), port: Number(args.sshd.slice(split + 1)) };
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(args.keyFile)) writeFileSync(args.keyFile, randomBytes(32).toString('hex'), { mode: 0o600 });
  const seed = Buffer.from(readFileSync(args.keyFile, 'utf8').trim(), 'hex');
  if (seed.length !== 32) throw new Error('The key file must hold a 32-byte seed as hex.');
  const listener = await startStandInListener({
    keyPair: DHT.keyPair(seed),
    sshd: args.sshdAddress,
    allowed: args.any ? 'any' : args.allow,
    onClient: (event, key) => console.log(`${event} ${key.slice(0, 8)}`),
  });
  console.log(`listener key: ${listener.publicKey}`);
  process.once('SIGINT', () => void listener.close().then(() => process.exit(0)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
