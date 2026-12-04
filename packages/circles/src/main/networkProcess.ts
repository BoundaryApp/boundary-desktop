/**
 * Entry point of the Circles network utilityProcess (ADR 0032 §1), bundled to
 * `.vite/build/circlesNetwork.js`. Hyperswarm, Corestore and Autobase stay external: their native
 * addons resolve prebuilds next to their own package folders, which a bundle would lose.
 *
 * `circles-start` runs the user's Circles (circleNetwork.ts). `start` is the phase 0 packaging
 * spike: it reports which native addons loaded, and in `seed` or `replicate` mode joins one
 * Hypercore's topic and replicates it.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import Autobase from 'autobase';
import Corestore, { type Hypercore } from 'corestore';
import HyperDHT from 'hyperdht';
import Hyperswarm from 'hyperswarm';
import { CircleNetwork } from './circleNetwork';
import type { SharedModelResponse } from './inferenceChannel';
import { FolderRuntime, handleFolderRequest } from './folderRuntime';
import { errorName } from './gatewayCommon';
import type {
  CirclesRequest,
  FolderReply,
  FolderRequest,
  MainToNetwork,
  NetworkSpikeMode,
  NetworkToMain,
} from './networkMessages';
import { reportFatalErrors } from './networkFatal';
import { processHealth } from './processHealth';
import { LinkConnectError, openListenerStream, type ListenerStream } from './stackLinkConnect';
import type { LinkPort } from '../shared';
import { createStackLinkMode } from './stackLinkMode';
import { runUnorderedProbe } from './unorderedProbe';

/** The addons ADR 0032 names; the process is no use without any of them. */
const REQUIRED_ADDONS = ['sodium-native', 'udx-native', 'rocksdb-native'];

const port = process.parentPort;
let store: Corestore | null = null;
let swarm: Hyperswarm | null = null;
let base: Autobase | null = null;
let circles: CircleNetwork | null = null;
let folderRuntime: FolderRuntime | null = null;
/** Folders whose change main hasn't been told about yet; sent once per turn of the loop. */
const changedFolders = new Set<string>();
let stopping = false;

function post(message: NetworkToMain): void {
  port.postMessage(message);
}

function log(message: string, data?: Record<string, unknown>): void {
  post({ type: 'log', message, data });
}

function diag(event: string, data: Record<string, unknown> = {}): void {
  post({ type: 'diag', at: Date.now(), event, data });
}

reportFatalErrors(process, { log, diag, print: (error) => console.error(error) });

/** How often the health record goes out while Circles run. */
const HEARTBEAT_MS = 60_000;
let heartbeat: ReturnType<typeof setInterval> | null = null;

/**
 * Once a minute: the network's shape plus how the process is doing. Event-loop lag is how late
 * this timer fired, which shows a process too busy to answer peers.
 */
function startHeartbeat(net: CircleNetwork): void {
  let expected = Date.now() + HEARTBEAT_MS;
  heartbeat = setInterval(() => {
    const now = Date.now();
    diag('net.heartbeat', {
      lagMs: Math.max(0, now - expected),
      ...processHealth(),
      sharedCalls: sharedCalls.size,
      ...net.diagnostics(),
    });
    expected = now + HEARTBEAT_MS;
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
}

/** require-addon wraps a failed dlopen; its cause names the real problem. */
function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
}

/**
 * Native addons in the CommonJS module cache, by package name. require-addon loads each
 * `prebuilds/<platform>-<arch>/<name>.node` through `require`, so a loaded addon is cached there.
 */
function loadedAddons(): { names: string[]; files: string[] } {
  const files = Object.keys(createRequire(import.meta.url).cache).filter((file) => file.endsWith('.node'));
  return { names: files.map((file) => path.basename(file, '.node')).sort(), files };
}

/** Opening the store opens RocksDB, its keys use sodium, and the swarm's DHT binds UDX sockets. */
async function openNetwork(storageDir: string, bootstrap: string[] | undefined, probe: boolean): Promise<void> {
  store = new Corestore(path.join(storageDir, 'corestore'));
  await store.ready();
  swarm = new Hyperswarm(bootstrap ? { bootstrap } : {});
  swarm.on('connection', (connection, peer) => {
    store?.replicate(connection);
    log('peer connected', { peer: peer.publicKey.toString('hex').slice(0, 12), peers: swarm?.connections.size });
    connection.once('close', () => log('peer disconnected', { peers: swarm?.connections.size }));
    connection.on('error', (err: unknown) => log('peer connection error', { error: errorMessage(err) }));
    if (probe) runUnorderedProbe(connection, (summary) => log('unordered probe', { ...summary }));
  });
  // A local single-writer Autobase, to show the module runs here too; nothing replicates it.
  base = new Autobase(store.namespace('autobase-spike'), null, {
    open: (viewStore) => viewStore.get({ name: 'view' }),
    apply: async (nodes, view) => {
      for (const node of nodes) await view.append(JSON.stringify(node.value));
    },
    valueEncoding: 'json',
  });
  await base.ready();
  log('autobase ready', { writable: base.writable, isIndexer: base.isIndexer });
}

async function logBlocks(core: Hypercore, from: number): Promise<number> {
  for (let index = from; index < core.length; index++) {
    const block = await core.get(index);
    log('block', { index, text: block?.toString('utf8') ?? null });
  }
  return core.length;
}

async function seed(): Promise<void> {
  const core = store!.get({ name: 'circles-spike' });
  await core.ready();
  await core.append(`Boundary circles spike block ${core.length}, written ${new Date().toISOString()}`);
  log('seeding hypercore', { key: core.key.toString('hex'), length: core.length });
  await swarm!.join(core.discoveryKey, { server: true, client: true }).flushed();
  log('announced on topic', { discoveryKey: core.discoveryKey.toString('hex') });
}

async function replicate(keyHex: string): Promise<void> {
  const core = store!.get({ key: Buffer.from(keyHex, 'hex') });
  await core.ready();
  swarm!.join(core.discoveryKey, { server: true, client: true });
  // update() waits for peers while a search is running, so the first update sees the seed's length.
  const searched = core.findingPeers();
  void swarm!.flush().then(searched);
  log('looking for peers', { discoveryKey: core.discoveryKey.toString('hex') });
  await core.update();
  let logged = await logBlocks(core, 0);
  log('replicated', { length: core.length });
  core.on('append', () => {
    void logBlocks(core, logged).then((length) => {
      logged = length;
      log('replicated', { length });
    });
  });
}

async function start(storageDir: string, mode: NetworkSpikeMode, bootstrap: string[] | undefined): Promise<void> {
  // Seed and replicate also measure unordered messages on each connection (unorderedProbe.ts).
  await openNetwork(storageDir, bootstrap, mode.kind !== 'load');
  const addons = loadedAddons();
  const missing = REQUIRED_ADDONS.filter((name) => !addons.names.includes(name));
  log('native addons loaded', { addons: addons.names, files: addons.files });
  post({ type: 'addons', loaded: addons.names, missing });
  if (missing.length > 0) return;
  if (mode.kind === 'seed') await seed();
  if (mode.kind === 'replicate') await replicate(mode.key);
}

async function startCircles(message: Extract<MainToNetwork, { type: 'circles-start' }>): Promise<void> {
  let pending = false;
  const net = new CircleNetwork({
    storageDir: message.storageDir,
    identitySeed: Buffer.from(message.identitySeed, 'hex'),
    deviceSeed: Buffer.from(message.deviceSeed, 'hex'),
    name: message.name,
    bootstrap: message.bootstrap,
    // Changes come in bursts (an update, then peers); send one snapshot per turn of the loop.
    onChange: () => {
      if (pending) return;
      pending = true;
      setImmediate(() => {
        pending = false;
        if (circles) post({ type: 'circles-snapshot', snapshot: circles.snapshot() });
      });
    },
    usage: message.usage,
    onUsage: (served, serving) => post({ type: 'share-usage', served, serving }),
    serviceUsage: message.serviceUsage,
    onServiceUsage: (served) => post({ type: 'service-usage', served }),
    onSignal: (signal) => post({ type: 'signal-received', signal }),
    onRecord: (change) => post({ type: 'record-changed', change }),
    onChat: (update) => post({ type: 'chat-update', update }),
    onPaired: (secrets) => post({ type: 'circle-paired', secrets }),
    onRemoved: (key) => post({ type: 'circle-removed', key }),
    onMemberLeft: (left) => post({ type: 'member-left', ...left }),
    onFolderChange: (key) => {
      folderRuntime?.viewChanged(key);
      folderChanged(key);
    },
    log,
    diag,
  });
  const started = Date.now();
  await net.ready();
  circles = net;
  folderRuntime = new FolderRuntime({
    folders: net.folders,
    stateDir: path.join(message.storageDir, 'folder-mirrors'),
    onStatus: folderChanged,
    log,
  });
  for (const secrets of message.circles) {
    // One Circle that won't open shouldn't keep the others offline.
    await net.openCircle(secrets).catch((err: unknown) => {
      log('circle failed to open', { circle: secrets.key?.slice(0, 12) ?? null, error: errorMessage(err) });
    });
  }
  post({ type: 'circles-ready', snapshot: net.snapshot() });
  diag('net.circles-open', { circles: message.circles.length, ms: Date.now() - started, ...net.diagnostics() });
  startHeartbeat(net);
}

function folderChanged(key: string): void {
  if (changedFolders.size === 0) {
    setImmediate(() => {
      for (const changed of changedFolders) post({ type: 'folder-changed', key: changed });
      changedFolders.clear();
    });
  }
  changedFolders.add(key);
}

/** Runs one shared folder request (ADR 0049). */
async function handleFolder(request: FolderRequest): Promise<FolderReply> {
  if (!circles || !folderRuntime) throw new Error('Circles are not running.');
  return handleFolderRequest(circles.folders, folderRuntime, request);
}

const isFolderRequest = (request: CirclesRequest): request is FolderRequest => request.op.startsWith('folder-');

/** The fields a successful `circles-reply` carries besides its type, id and `ok`. */
type CirclesReplyFields = Omit<Extract<NetworkToMain, { type: 'circles-reply'; ok: true }>, 'type' | 'id' | 'ok'>;

/** Runs one request and names the reply field its result goes in; most requests reply with none. */
async function handleCircles(request: Exclude<CirclesRequest, FolderRequest>): Promise<CirclesReplyFields> {
  const net = circles;
  if (!net) throw new Error('Circles are not running.');
  switch (request.op) {
    case 'create':
      return { secrets: await net.createCircle(request.name) };
    case 'join':
      return { secrets: await net.joinCircle(request.code) };
    case 'join-cancel':
      net.cancelJoin();
      return {};
    case 'invite':
      return { invite: await net.createInvite(request.key, request.expiresAt) };
    case 'revoke-invite':
      await net.revokeInvite(request.key, request.inviteId);
      return {};
    case 'set-role':
      await net.setRole(request.key, request.identity, request.role);
      return {};
    case 'remove-member':
      await net.removeMember(request.key, request.identity);
      return {};
    case 'leave':
      await net.leaveCircle(request.key);
      return {};
    case 'delete':
      await net.deleteCircle(request.key);
      return {};
    case 'set-name':
      net.setName(request.name);
      return {};
    case 'publish-offer':
      await net.publishOffer(request.key, request.offer);
      return {};
    case 'withdraw-offer':
      await net.withdrawOffer(request.key);
      return {};
    case 'share-upstream':
      net.setShareUpstream(request.upstream, request.limits);
      return {};
    case 'service-sharing':
      net.setServiceSharing(request.sharing);
      return {};
    case 'public-address':
      return { address: net.publicAddress() };
    case 'call-context':
      return { context: net.callContext(request.key, request.to) };
    case 'call-tunnel':
      if (request.action === 'open') return { tunnel: { port: await net.openCallTunnel(request.key, request.to, request.tunnel, request.device) } };
      return {
        tunnel: { stats: net.callTunnelStats(request.key, request.to, request.tunnel, { close: request.action === 'close' }) },
      };
    case 'record-set':
      await net.setRecord(request.key, request.app, request.scope, request.record, request.value, { keep: request.keep });
      return {};
    case 'record-del':
      await net.deleteRecord(request.key, request.app, request.scope, request.record, request.identity);
      return {};
    case 'records-list':
      return { records: await net.listRecords(request.key, request.app) };
    case 'chat-channels':
      return { chat: { channels: await net.listChannels(request.key, request.reads, request.channelMentions) } };
    case 'chat-messages':
      return { chat: await net.listMessages(request.key, request.channel, { before: request.before, limit: request.limit }) };
    case 'chat-post':
      return { chat: { id: await net.postMessage(request.key, request.channel, request.text, { shared: request.shared, mentions: request.mentions, reply: request.reply }) } };
    case 'chat-message':
      return { chat: { message: await net.getMessage(request.key, request.channel, request.ref) } };
    case 'chat-edit':
      await net.editMessage(request.key, request.channel, request.id, request.text, request.mentions);
      return {};
    case 'chat-delete':
      await net.deleteMessage(request.key, request.channel, request.author, request.id);
      return {};
    case 'chat-react':
      await net.reactMessage(request.key, request.channel, { author: request.author, id: request.id }, request.emoji, request.on);
      return {};
  }
}

/** Shared-model calls in flight, by main's id, so main can cancel them. */
const sharedCalls = new Map<number, AbortController>();

/** Runs one call to a member's shared model or service and streams its reply to main. */
async function runSharedCall(
  id: number,
  start: (net: CircleNetwork, signal: AbortSignal) => Promise<SharedModelResponse>
): Promise<void> {
  const abort = new AbortController();
  sharedCalls.set(id, abort);
  try {
    const net = circles;
    if (!net) throw new Error('Circles are not running.');
    const response = await start(net, abort.signal);
    post({ type: 'shared-head', id, status: response.status, contentType: response.contentType });
    try {
      for await (const chunk of response.body) post({ type: 'shared-chunk', id, data: chunk as Buffer });
      post({ type: 'shared-end', id });
    } catch (err) {
      post({ type: 'shared-end', id, error: errorMessage(err) });
    }
  } catch (err) {
    post({ type: 'shared-end', id, error: errorMessage(err) });
  } finally {
    sharedCalls.delete(id);
  }
}

/** First bytes of a stream, as text, or what it had when it ended or `ms` passed. */
function readBanner(stream: ListenerStream, bytes: number, ms: number): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const done = () => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('close', done);
      resolve(Buffer.concat(chunks).subarray(0, bytes).toString('utf8'));
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length >= bytes) done();
    };
    const timer = setTimeout(done, ms);
    stream.on('data', onData);
    stream.on('close', done);
  });
}

const SPIKE_CONNECT_MS = 60_000;

/** The stack link spike: one stream to the listener, the server's first bytes, then exit. */
async function runStackLinkSpike(message: Extract<MainToNetwork, { type: 'stack-link-spike' }>): Promise<void> {
  const keys = HyperDHT.keyPair(Buffer.from(message.seed, 'hex'));
  const clientKey = keys.publicKey.toString('hex').slice(0, 8);
  const dht = new HyperDHT();
  // This process opens no store, so only the DHT's addons are expected.
  const addons = loadedAddons();
  post({ type: 'addons', loaded: addons.names, missing: ['sodium-native', 'udx-native'].filter((name) => !addons.names.includes(name)) });
  const started = Date.now();
  try {
    const stream = await openListenerStream(dht, Buffer.from(message.listenerKey, 'hex'), keys, SPIKE_CONNECT_MS);
    const ms = Date.now() - started;
    // A stream error ends the read through `close`; without a listener it would throw.
    stream.on('error', () => {});
    const banner = await readBanner(stream, 32, 10_000);
    stream.destroy();
    post({ type: 'stack-link-spike-done', ok: true, ms, banner, rssMb: processHealth().rssMb, clientKey });
  } catch (err) {
    post({
      type: 'stack-link-spike-done',
      ok: false,
      code: err instanceof LinkConnectError ? err.code : 'UNKNOWN',
      ms: Date.now() - started,
      clientKey,
    });
  } finally {
    await dht.destroy({ force: true }).catch(() => {});
    setImmediate(() => process.exit(0));
  }
}

/** Stack links: one DHT for the process, made on the first open. Opens no Circles store. */
const stackLinks = createStackLinkMode({
  dht: () => {
    const addons = loadedAddons();
    post({
      type: 'stack-link-ready',
      addonsMissing: ['sodium-native', 'udx-native'].filter((name) => !addons.names.includes(name)),
    });
    return new HyperDHT();
  },
  post,
});

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await stackLinks.stop();
  if (heartbeat) clearInterval(heartbeat);
  if (circles) diag('net.stopping', circles.diagnostics());
  // In order: the Autobase closes its sessions on the store, which fails once the store is closed.
  const errors: string[] = [];
  for (const close of [() => folderRuntime?.close(), () => circles?.close(), () => swarm?.destroy(), () => base?.close(), () => store?.close()]) {
    try {
      await close();
    } catch (err) {
      errors.push(errorMessage(err));
    }
  }
  if (errors.length > 0) log('close failed', { errors });
  post({ type: 'stopped' });
  // The parent port keeps the process alive; leave once the swarm and store are closed.
  setImmediate(() => process.exit(0));
}

port.on('message', (event: { data: MainToNetwork; ports?: unknown[] }) => {
  const message = event.data;
  switch (message.type) {
    case 'start':
      if (store) return;
      start(message.storageDir, message.mode, message.bootstrap).catch((err: unknown) => {
        post({ type: 'start-failed', error: errorMessage(err), addons: loadedAddons().names });
      });
      return;
    case 'circles-start':
      if (circles || store) return;
      startCircles(message).catch((err: unknown) => {
        post({ type: 'start-failed', error: errorMessage(err), addons: loadedAddons().names });
      });
      return;
    case 'circles-request': {
      const { id, request } = message;
      if (isFolderRequest(request)) {
        handleFolder(request).then(
          (folders) => post({ type: 'circles-reply', id, ok: true, folders }),
          (err: unknown) => post({ type: 'circles-reply', id, ok: false, error: errorMessage(err), kind: errorName(err) })
        );
        return;
      }
      handleCircles(request).then(
        (fields) => post({ type: 'circles-reply', id, ok: true, ...fields }),
        (err: unknown) => post({ type: 'circles-reply', id, ok: false, error: errorMessage(err), kind: errorName(err) })
      );
      return;
    }
    case 'shared-request':
      void runSharedCall(message.id, (net, signal) => net.requestSharedModel(message.key, message.provider, message.request, signal));
      return;
    case 'service-request':
      void runSharedCall(message.id, (net, signal) => net.requestService(message.key, message.provider, message.request, signal));
      return;
    case 'shared-cancel':
      sharedCalls.get(message.id)?.abort();
      return;
    case 'signal-send':
      try {
        circles?.sendSignal(message.key, message.topic, message.payload, message.to);
      } catch (err) {
        // Sent just as this Circle closed, or bad input main didn't catch.
        log('signal not sent', { error: errorMessage(err) });
      }
      return;
    case 'signal-topics':
      circles?.setSignalTopics(message.topics);
      return;
    case 'record-apps':
      circles?.setRecordApps(message.apps);
      return;
    case 'stack-link-spike':
      void runStackLinkSpike(message);
      return;
    case 'stack-link-stop':
      // A process forked only for stack links has nothing else to do; leave once the DHT is closed.
      void stackLinks.stop().finally(() => setImmediate(() => process.exit(0)));
      return;
    case 'stack-link-open':
    case 'stack-link-close':
      stackLinks.handle(message, (event.ports ?? []) as unknown as LinkPort[]);
      return;
    case 'stop':
      void stop();
      return;
  }
});
