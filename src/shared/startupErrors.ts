import { APP_NAME } from './buildIdentity';
import { machineWord, type HostNoun } from './hostRunLabel';
/**
 * Plain-language versions of assistant-stack start-up errors (ADR 0029). The raw
 * message stays available under Show details; this is what the user reads first.
 */

export type StartupErrorKind =
  | 'disk'
  | 'port'
  | 'address-pools'
  | 'runtime'
  | 'engine-kept'
  | 'docker-old'
  | 'rate-limit'
  | 'download'
  | 'network'
  | 'checksum'
  | 'python'
  | 'upgrade'
  | 'unfinished-update'
  | 'health'
  | 'slow-start'
  | 'setup'
  | 'compose'
  | 'unknown';

export interface StartupErrorDescription {
  kind: StartupErrorKind;
  /** Headline: what went wrong, in the user's terms. */
  title: string;
  /** What it means and what to do next. */
  body: string;
}

interface Rule {
  kind: StartupErrorKind;
  test: RegExp;
  title: string | ((host: HostNoun) => string);
  /** `null` uses the raw message, for errors already written for users. */
  body: string | null | ((message: string, host: HostNoun) => string);
}

/**
 * Docker's and Podman's errors when every subnet in the engine's address pools is taken, so a
 * new network can't be created. Docker's has no other cause.
 */
export const ADDRESS_POOLS_EXHAUSTED =
  /all predefined address pools have been fully subnetted|could not find free subnet from subnet pools/i;

/** Starts the line the main process adds to that error naming projects with unused networks. */
export const UNUSED_NETWORK_PROJECTS_LABEL = 'Compose projects with unused networks: ';

/**
 * Starts the error of a start that ran local images from before a stack update, because building the
 * new ones couldn't reach the internet. First, since container logs are cut from the end.
 */
export const UNFINISHED_UPDATE_NOTE =
  'The local images are from before the last stack update: building the new ones needs the internet.';

/** Starts the error of a bundled engine that exists and didn't start. Boundary leaves it as it is. */
export const ENGINE_KEPT_NOTE = 'The existing container engine did not start and was left as it is.';

function addressPoolsBody(message: string): string {
  if (/could not find free subnet/i.test(message)) {
    return 'Podman gives each network its own range of addresses, and every range is taken. Remove networks you no longer use with podman network prune, then try again.';
  }
  const line = message.split('\n').find((l) => l.startsWith(UNUSED_NETWORK_PROJECTS_LABEL));
  const projects = line ? line.slice(UNUSED_NETWORK_PROJECTS_LABEL.length).trim() : '';
  const remove = projects
    ? `These Compose projects have networks that no running container uses: ${projects}. For each one you don’t need running, docker compose -p <name> down removes its containers and networks and keeps its volumes.`
    : 'For Compose projects you don’t need running, docker compose down in the project’s folder removes its containers and networks and keeps its volumes.';
  return `Docker gives each Compose project its own network, and a stopped project keeps its network, so Docker has no addresses left for a new one. ${remove} Or add address pools under default-address-pools in Docker Desktop’s Settings, Docker Engine. Then try again.`;
}

/** Heads a container's log tail appended to an error. */
export function containerLogsHeading(service: string): string {
  return `--- ${service} logs, last lines ---`;
}

/** Appended log tails, from the first heading on. Their text can name any cause. */
const CONTAINER_LOG_SECTIONS = /\n\n--- [\w.-]+ logs, last lines ---\n[\s\S]*$/;

/** The first container a timed-out start was still waiting on (composeTimeoutMessage). */
const STILL_WAITING_ON = /Still waiting on: (.+?) \((?=boundary-)/;

const hostTitle = (host: HostNoun): string => host.replace('this', 'This');

function slowStartBody(message: string, host: HostNoun): string {
  const waiting = STILL_WAITING_ON.exec(message)?.[1];
  if (waiting) {
    return `${waiting} didn’t report ready before the time limit, so the start stopped. A busy ${machineWord(host)} can cause this. Try again, and if it stops at the same place, the details show its last log lines.`;
  }
  return 'The first start downloads and builds every tool, and this one ran past the time limit. Try again: finished downloads are kept, so the next start picks up where this one stopped.';
}

// First match wins, so specific causes come before the wrappers that carry them
// (a port clash arrives inside "Compose exited with code 1: …").
const RULES: Rule[] = [
  {
    kind: 'disk',
    test: /no space left on device|ENOSPC/i,
    title: (host) => `${hostTitle(host)} is out of disk space`,
    body: 'Your tools need room for their downloads. Free up some space, then try again.',
  },
  {
    kind: 'address-pools',
    test: ADDRESS_POOLS_EXHAUSTED,
    title: 'The container engine has run out of network addresses',
    body: addressPoolsBody,
  },
  {
    kind: 'runtime',
    test: /only one VM can be active/i,
    title: 'Another container engine is running',
    body: (_message, host) => `${hostTitle(host)} can run one Podman machine at a time. If another copy of ${APP_NAME} is open, quit it. Otherwise stop the other machine, then try again.`,
  },
  {
    kind: 'engine-kept',
    test: new RegExp(ENGINE_KEPT_NOTE),
    title: 'The container engine didn’t start',
    body: (_message, host) =>
      `Everything stored in it is still on ${host}. Try again, and if it fails the same way, restart ${host}. ${APP_NAME} also works with Docker Desktop: open it, then try again. Its tools start there without what is stored in this engine.`,
  },
  {
    // Compose's refusal when the engine can't run the stack's health checks.
    kind: 'docker-old',
    test: /require Docker Engine v?\d+ or later/i,
    title: 'Your Docker is too old for your tools',
    body: 'Your tools need a newer Docker Engine than the one that is running. Update Docker, then try again.',
  },
  {
    kind: 'port',
    test: /port is already allocated|address already in use|EADDRINUSE/i,
    title: `Another app is using a port ${APP_NAME} needs`,
    body: (_message, host) =>
      `Something else on ${host} is using one of the network ports your tools need, often another copy of these tools or a developer server. Quit it, then try again.`,
  },
  {
    kind: 'runtime',
    test: /cannot connect to the docker daemon|is the docker daemon running|docker daemon is not running|socket not found|podman machine|unable to connect to podman/i,
    title: 'The container engine isn’t responding',
    body:
      `${APP_NAME} runs each tool in a container, and the engine that runs them didn’t answer. If you use Docker Desktop, open it and wait until it says it’s running, then try again.`,
  },
  {
    kind: 'rate-limit',
    test: /toomanyrequests|too many requests|rate limit/i,
    title: `The download server asked ${APP_NAME} to slow down`,
    body: 'Too many downloads came from this network in a short time. Wait a few minutes, then try again.',
  },
  {
    // The server answered, so the connection is fine; the file isn't there or the server failed.
    kind: 'download',
    test: /failed to download[^(]*\((4|5)\d\d/i,
    title: 'The download isn’t available right now',
    body:
      `The server didn’t return the files ${APP_NAME} asked for. It may be having trouble. Try again later, and if it keeps happening, check for a ${APP_NAME} update.`,
  },
  {
    kind: 'network',
    test: /fetch failed|ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNRESET|ETIMEDOUT|network is unreachable|TLS handshake timeout|i\/o timeout|dial tcp|no such host|server misbehaving|failed to download/i,
    title: 'Couldn’t download your tools',
    body: (_message, host) =>
      `Part of what your tools need isn’t on ${host} yet, and ${APP_NAME} couldn’t reach the internet to download it. This can happen on a first start, after an update, or when container images were removed. Connect to the internet, then try again. Once a start finishes, later starts work offline.`,
  },
  {
    kind: 'checksum',
    test: /checksum/i,
    title: 'The download was damaged',
    body: `Part of the download didn’t match what ${APP_NAME} expected, so it wasn’t used. Try again to download it fresh.`,
  },
  {
    kind: 'python',
    test: /setup needs Python/i,
    title: 'Setup needs Python 3',
    body: null,
  },
  {
    kind: 'upgrade',
    test: /before upgrading it/i,
    title: 'Couldn’t update your tools',
    body: `${APP_NAME} stops your tools to update them, and they didn’t stop. Try again.`,
  },
  {
    // After the causes a user can fix offline (a busy port, a stopped engine), before the rest.
    kind: 'unfinished-update',
    test: new RegExp(UNFINISHED_UPDATE_NOTE),
    title: 'Your tools need the internet to finish updating',
    body: (_message, host) =>
      `${APP_NAME} couldn’t reach the internet to finish updating your tools, and they didn’t start with the older versions on ${host}. Connect to the internet, then try again. Once a start finishes, later starts work offline.`,
  },
  {
    kind: 'health',
    test: /did not become healthy|did not answer on/i,
    title: 'Your assistant didn’t respond in time',
    body: (_message, host) =>
      `The assistant didn’t answer its health check before the time limit. A busy or slow ${machineWord(host)} can cause this. Try again, and if it happens again, the details show what it was doing.`,
  },
  {
    // Before 'setup': the tail of a timed-out `up` can name config.yaml.
    kind: 'slow-start',
    test: /compose timed out/i,
    title: 'Starting your tools took too long',
    body: slowStartBody,
  },
  {
    kind: 'setup',
    test: /setup\.sh|config\.yaml/i,
    title: 'One-time setup didn’t finish',
    body: 'The step that prepares your tools stopped with an error. Try again, and if it fails the same way, the details show its output.',
  },
  {
    kind: 'compose',
    test: /compose exited/i,
    title: 'Some of your tools didn’t start',
    body: 'One or more tools stopped while starting. Try again, and if it fails the same way, the details show which one and why.',
  },
];

/** `host` names the computer the app runs on, as in `hostRunLabel`. */
export function describeStartupError(
  raw: string | null | undefined,
  host: HostNoun = 'this Mac'
): StartupErrorDescription {
  const message = (raw ?? '').trim().replace(CONTAINER_LOG_SECTIONS, '');
  const rule = RULES.find((r) => r.test.test(message));
  if (!rule) {
    return {
      kind: 'unknown',
      title: 'Your assistant didn’t start',
      body: 'Something went wrong while starting your tools. Try again, and if it fails the same way, the details show what happened.',
    };
  }
  const body = typeof rule.body === 'function' ? rule.body(message, host) : (rule.body ?? message);
  const title = typeof rule.title === 'function' ? rule.title(host) : rule.title;
  return { kind: rule.kind, title, body };
}
