/**
 * Decides which Circle chat messages become macOS notifications. It holds no Electron or store
 * references: the caller supplies the Circle's facts, this device's preferences, and `show`.
 *
 * Messages are queued per Circle and flushed 1,500 ms after the first one (main's clock, not the
 * message's `at`). At flush, messages read or being viewed are dropped, the Circle's level picks
 * which remain, and up to three become notices. More than three become one summary.
 */
import {
  mentionsMe,
  resolveNotifyLevel,
  repliesToMe,
  shortKey,
  type CircleMessage,
  type CircleMessageRef,
  type CircleNotifyGlobal,
  type CircleNotifyPrefs,
  type DirectMessage,
} from '../shared';

const BATCH_MS = 1500;
const MAX_INDIVIDUAL = 3;
const MAX_BODY = 150;

export interface CircleNotice {
  title: string;
  body: string;
  open: { circleKey: string; channel: string; ref: CircleMessageRef };
}

export interface CircleNotifierDeps {
  identity: () => string;
  /** Null when this device no longer has the Circle. */
  describe: (
    circleKey: string,
  ) => Promise<{ name: string; people: number; channelNames: Record<string, string> } | null>;
  prefs: (circleKey: string) => CircleNotifyPrefs;
  global: () => CircleNotifyGlobal;
  show: (notice: CircleNotice) => void;
  /** Counts, short keys, levels and reasons only. Never names or message text. */
  log: (data: Record<string, unknown>) => void;
}

/** An edit, delete or confirmation, or a message that disappeared when its order settled. */
export type CircleMessageChange =
  | { kind: 'changed'; message: CircleMessage }
  | ({ kind: 'gone'; circleKey: string; channel: string } & CircleMessageRef);

export interface Viewing {
  circleKey: string;
  channel: string;
  focused: boolean;
}

interface Queued {
  message: CircleMessage;
  /** `noteRead` ran for its channel after it was queued. */
  read: boolean;
  /** A direct message (ADR 0054 §10); its `channel` is `dm:` and the sender's identity. */
  direct?: true;
}

/** Where a direct conversation is viewed and opened: the slot a channel id would take. */
const directChannel = (peer: string): string => `dm:${peer}`;

/** A direct message in the shape the queue holds, under the sender's name. */
function fromDirect(circleKey: string, peer: string, name: string, message: DirectMessage): CircleMessage {
  return {
    circleKey,
    channel: directChannel(peer),
    author: message.author,
    id: message.id,
    name,
    agent: null,
    text: message.text,
    at: message.at,
    confirmed: true,
    edited: message.edited,
    deleted: message.deleted ? 'author' : null,
    shared: null,
    call: null,
    mentions: null,
    reply: null,
    reactions: [],
    mine: message.mine,
  };
}

/** Message text with Markdown removed, at most 150 characters (`…` when cut). */
export function plainPreview(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~#>`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > MAX_BODY ? `${plain.slice(0, MAX_BODY - 1)}…` : plain;
}

/** What titles and bodies depend on: who this device is, the Circle, and its settings. */
export interface NoticeContext {
  me: string;
  circle: { name: string; channelNames: Record<string, string> };
  /** Whether an @channel mention counts as a mention of this user. */
  channelMentions: boolean;
  showText: boolean;
  /** The messages in this batch that are direct messages. */
  fromDm: ReadonlySet<CircleMessage>;
}

type NotifyLevel = ReturnType<typeof resolveNotifyLevel>;

const isMention = (m: CircleMessage, ctx: NoticeContext): boolean =>
  mentionsMe(m.mentions, ctx.me, ctx.channelMentions) || repliesToMe(m, ctx.me);

const openOf = (m: CircleMessage): CircleNotice['open'] => ({
  circleKey: m.circleKey,
  channel: m.channel,
  ref: { author: m.author, id: m.id },
});

/** Splits a batch into messages still worth showing and counts of those read or being viewed. */
function partition(
  batch: readonly Queued[],
  isViewed: (circleKey: string, channel: string) => boolean,
): { live: CircleMessage[]; fromDm: Set<CircleMessage>; read: number; viewing: number } {
  const out = { live: [] as CircleMessage[], fromDm: new Set<CircleMessage>(), read: 0, viewing: 0 };
  for (const q of batch) {
    if (q.read) out.read += 1;
    else if (isViewed(q.message.circleKey, q.message.channel)) out.viewing += 1;
    else {
      out.live.push(q.message);
      if (q.direct) out.fromDm.add(q.message);
    }
  }
  return out;
}

/** The live messages the Circle's level keeps: all, only mentions and direct messages, or none. */
function keptFor(live: CircleMessage[], level: NotifyLevel, enabled: boolean, ctx: NoticeContext): CircleMessage[] {
  if (!enabled || level === 'nothing') return [];
  if (level === 'all') return live;
  return live.filter((m) => ctx.fromDm.has(m) || isMention(m, ctx));
}

/** One notice for a batch too large to show singly. It opens the newest mention, else the newest. */
function summaryNotice(kept: CircleMessage[], ctx: NoticeContext): CircleNotice {
  const newestMention = [...kept].reverse().find((m) => isMention(m, ctx) || ctx.fromDm.has(m));
  let tail = '';
  if (newestMention) {
    tail = ctx.fromDm.has(newestMention)
      ? ` · ${newestMention.name} sent you a direct message`
      : ` · ${newestMention.name} mentioned you`;
  }
  return {
    title: ctx.circle.name,
    body: `${kept.length} new messages${tail}`,
    open: openOf(newestMention ?? kept[kept.length - 1]),
  };
}

/** The notice for one message: a direct message, a reply, a mention, an agent post or a plain post. */
export function noticeFor(m: CircleMessage, ctx: NoticeContext): CircleNotice {
  const preview = (fallback: string): string => (ctx.showText ? plainPreview(m.text) || fallback : fallback);
  if (ctx.fromDm.has(m)) {
    return { title: `${m.name} · Direct message in ${ctx.circle.name}`, body: preview('New message'), open: openOf(m) };
  }
  const where = `#${ctx.circle.channelNames[m.channel] ?? m.channel}`;
  const mention = isMention(m, ctx);
  const reply = repliesToMe(m, ctx.me);
  let title: string;
  if (reply) title = `${m.agent ? `${m.name}’s ${m.agent.name}` : m.name} replied to you in ${where}`;
  else if (mention && m.mentions?.members.includes(ctx.me) === true) title = `${m.name} mentioned you in ${where}`;
  else if (mention) title = `${m.name} mentioned ${where}`;
  else if (m.agent) title = `${m.name}’s ${m.agent.name} in ${where}`;
  else title = `${m.name} in ${where}`;

  let body: string;
  if (m.call && m.call.ended === undefined) body = `${m.name} started a call in ${where}`;
  else body = preview(reply ? 'Replied to you' : mention ? 'Mentioned you' : 'New message');
  return { title: `${title} · ${ctx.circle.name}`, body, open: openOf(m) };
}

export function createCircleNotifier(
  deps: CircleNotifierDeps,
  /** What the renderer showed before this notifier existed, such as before a network restart. */
  initialViewing: Viewing | null = null,
): {
  onMessage(message: CircleMessage): void;
  onChange(change: CircleMessageChange): void;
  /** A direct message from `peer`, the first time this device sees it. */
  onDirect(circleKey: string, peer: string, name: string, message: DirectMessage): void;
  /** An edit or delete of a direct message from `peer`. */
  onDirectChange(circleKey: string, peer: string, name: string, message: DirectMessage): void;
  noteRead(circleKey: string, channel: string): void;
  setViewing(viewing: Viewing | null): void;
  dispose(): void;
} {
  const queues = new Map<string, Queued[]>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let viewing: Viewing | null = initialViewing;
  let disposed = false;

  const isViewed = (circleKey: string, channel: string): boolean =>
    viewing !== null && viewing.focused && viewing.circleKey === circleKey && viewing.channel === channel;

  async function flush(circleKey: string): Promise<void> {
    timers.delete(circleKey);
    const batch = queues.get(circleKey) ?? [];
    queues.delete(circleKey);
    if (disposed || batch.length === 0) return;

    const log: Record<string, unknown> = { circle: shortKey(circleKey), queued: batch.length, shown: 0, summary: false };

    let circle: Awaited<ReturnType<CircleNotifierDeps['describe']>>;
    try {
      circle = await deps.describe(circleKey);
    } catch {
      if (!disposed) deps.log({ ...log, reason: 'describe failed' });
      return;
    }
    if (disposed) return;
    if (!circle) {
      deps.log({ ...log, reason: 'no circle' });
      return;
    }

    const { live, fromDm, read, viewing: viewed } = partition(batch, isViewed);
    const prefs = deps.prefs(circleKey);
    const level = resolveNotifyLevel(prefs.level, circle.people);
    const global = deps.global();
    const ctx: NoticeContext = {
      me: deps.identity(),
      circle,
      channelMentions: prefs.channelMentions,
      showText: global.showText,
      fromDm,
    };
    const kept = keptFor(live, level, global.enabled, ctx);
    const dropped = { read, viewing: viewed, level: live.length - kept.length };

    const summary = kept.length > MAX_INDIVIDUAL;
    const notices = summary ? [summaryNotice(kept, ctx)] : kept.map((m) => noticeFor(m, ctx));

    deps.log({ ...log, summary, shown: notices.length, level, dropped, showText: global.showText });
    for (const n of notices) deps.show(n);
  }

  /** Queues a message unless its channel is being viewed, and starts its Circle's batch window. */
  function enqueue(message: CircleMessage, direct?: true): void {
    if (isViewed(message.circleKey, message.channel)) return;
    const queue = queues.get(message.circleKey) ?? [];
    queue.push(direct ? { message, read: false, direct } : { message, read: false });
    queues.set(message.circleKey, queue);
    if (!timers.has(message.circleKey)) {
      timers.set(message.circleKey, setTimeout(() => void flush(message.circleKey), BATCH_MS));
    }
  }

  function onChange(change: CircleMessageChange): void {
    const key = change.kind === 'changed' ? change.message.circleKey : change.circleKey;
    const ref = change.kind === 'changed' ? change.message : change;
    const queue = queues.get(key);
    const index = queue?.findIndex(
      (q) => q.message.channel === ref.channel && q.message.author === ref.author && q.message.id === ref.id,
    );
    if (!queue || index === undefined || index === -1) return;
    // A deleted or vanished message is dropped; an edit replaces the text the notice will show.
    if (change.kind === 'gone' || change.message.deleted) queue.splice(index, 1);
    else queue[index] = { ...queue[index], message: change.message };
  }

  return {
    onMessage(message) {
      if (disposed || message.mine || message.deleted) return;
      enqueue(message);
    },
    onDirect(circleKey, peer, name, message) {
      if (disposed || message.mine || message.deleted) return;
      enqueue(fromDirect(circleKey, peer, name, message), true);
    },
    onDirectChange(circleKey, peer, name, message) {
      onChange({ kind: 'changed', message: fromDirect(circleKey, peer, name, message) });
    },
    onChange,
    noteRead(circleKey, channel) {
      for (const q of queues.get(circleKey) ?? []) {
        if (q.message.channel === channel) q.read = true;
      }
    },
    setViewing(next) {
      viewing = next;
    },
    dispose() {
      disposed = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      queues.clear();
    },
  };
}
