import type { CodingProgressEvent, CodingProgressStep } from '../../../../shared/types/codingProgress';
import { textOr } from '../../../../shared/utils/coerce';
import { isRecord } from '../../../../shared/utils/isRecord';
import type { OpenCodeEvent } from './openCodeEvents';

/** What a followed task is doing, folded from its OpenCode sessions' events and messages. */

export type TaskSnapshot = Pick<
  CodingProgressEvent,
  'lastActivityAt' | 'retryMessage' | 'step' | 'stepRunning' | 'output'
> & { state: 'working' | 'waiting-permission' | 'waiting-answer' | 'retrying' };

export const OUTPUT_CHARS = 4_096;
/** Text blocks kept: enough short ones to fill the output. */
const MAX_BLOCKS = 40;
const DETAIL_CHARS = 80;
const RETRY_CHARS = 200;

/** The input field that says what each OpenCode 2.x tool works on (`packages/core/src/tool/plugin`). */
const DETAIL_FIELD: Record<string, string> = {
  shell: 'command',
  read: 'path',
  write: 'path',
  edit: 'path',
  glob: 'pattern',
  grep: 'pattern',
  webfetch: 'url',
  websearch: 'query',
  subagent: 'description',
  skill: 'id',
};

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function toolStep(tool: string, input: unknown): CodingProgressStep {
  const value = isRecord(input) ? input[DETAIL_FIELD[tool] ?? ''] : null;
  return { tool, detail: typeof value === 'string' ? oneLine(value, DETAIL_CHARS) : '' };
}

function errorMessage(error: unknown): string {
  return isRecord(error) ? oneLine(textOr(error.message, ''), RETRY_CHARS) : '';
}

/** The records of a `{ data: [] }` body, or null for anything else. */
function rowsOf(body: unknown): Record<string, unknown>[] | null {
  return isRecord(body) && Array.isArray(body.data) ? body.data.filter(isRecord) : null;
}

/** Drops the waits a session owns. */
function forget(waiting: Map<string, string>, sessionId: string): void {
  for (const [id, owner] of waiting) if (owner === sessionId) waiting.delete(id);
}

interface RunningTool {
  sessionId: string;
  step: CodingProgressStep;
}

export class OpenCodeTaskState {
  /** The task's own session and its subagents'. */
  private readonly sessions: Set<string>;
  private readonly tools = new Map<string, RunningTool>();
  private lastStep: CodingProgressStep | undefined;
  private readonly retries = new Map<string, string>();
  private readonly permissions = new Map<string, string>();
  private readonly forms = new Map<string, string>();
  private blocks: { key: string; text: string }[] = [];

  constructor(
    private readonly rootId: string,
    private lastActivityAt: number
  ) {
    this.sessions = new Set([rootId]);
  }

  sessionIds(): Iterable<string> {
    return this.sessions;
  }

  /** True when the event was about this task. */
  apply(event: OpenCodeEvent, now: number): boolean {
    const { type, data } = event;
    const form = isRecord(data.form) ? data.form : null;
    const sessionId = textOr(data.sessionID, '') || textOr(form?.sessionID, '');
    if (type === 'session.created' && this.sessions.has(textOr(data.parentID, ''))) this.sessions.add(sessionId);
    if (!this.sessions.has(sessionId)) return false;
    this.lastActivityAt = Math.max(this.lastActivityAt, now);
    const toolKey = `${sessionId}:${textOr(data.id, '')}`;
    switch (type) {
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        this.settle(sessionId);
        break;
      case 'session.step.started':
      case 'session.step.failed':
      case 'session.reasoning.started':
        this.retries.delete(sessionId);
        break;
      case 'session.retry.scheduled':
        this.retries.set(sessionId, errorMessage(data.error));
        break;
      case 'session.text.started':
      case 'session.text.delta':
      case 'session.text.ended':
        this.retries.delete(sessionId);
        if (sessionId === this.rootId) this.takeText(event);
        break;
      case 'session.tool.input.started':
        this.retries.delete(sessionId);
        this.tools.set(toolKey, { sessionId, step: toolStep(textOr(data.name, ''), null) });
        break;
      case 'session.tool.called': {
        // The name came with the input's start; a call seen from here on has none.
        const tool = this.tools.get(toolKey)?.step.tool || 'tool';
        this.tools.set(toolKey, { sessionId, step: toolStep(tool, data.input) });
        break;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const ended = this.tools.get(toolKey);
        this.tools.delete(toolKey);
        if (ended) this.lastStep = ended.step;
        break;
      }
      case 'permission.asked':
        this.permissions.set(textOr(data.id, ''), sessionId);
        break;
      case 'permission.replied':
        this.permissions.delete(textOr(data.requestID, ''));
        break;
      case 'form.created':
        this.forms.set(textOr(form?.id, ''), sessionId);
        break;
      case 'form.replied':
      case 'form.cancelled':
        this.forms.delete(textOr(data.id, ''));
        break;
      default:
    }
    return true;
  }

  /**
   * Takes what OpenCode holds now for one of the task's sessions. A read that failed is null and
   * leaves what was known. Messages come newest first and stop at the last `idle`, which ends the
   * turn before this one.
   */
  restore(sessionId: string, from: { messages: unknown; permissions: unknown; forms: unknown }, now: number): void {
    this.sessions.add(sessionId);
    for (const [waiting, body] of [
      [this.permissions, from.permissions],
      [this.forms, from.forms],
    ] as const) {
      const listed = rowsOf(body);
      if (!listed) continue;
      forget(waiting, sessionId);
      for (const request of listed) waiting.set(textOr(request.id, ''), sessionId);
    }
    const messages = rowsOf(from.messages);
    if (!messages) return;
    this.retries.delete(sessionId);
    for (const [key, tool] of this.tools) if (tool.sessionId === sessionId) this.tools.delete(key);
    const idle = messages.findIndex((message) => message.type === 'idle');
    const turn = (idle < 0 ? messages : messages.slice(0, idle)).reverse();
    const seen = (time: unknown): void => {
      for (const at of isRecord(time) ? Object.values(time) : []) {
        // The container's clock can run ahead of the Mac's.
        if (typeof at === 'number') this.lastActivityAt = Math.max(this.lastActivityAt, Math.min(at, now));
      }
    };
    const blocks: { key: string; text: string }[] = [];
    turn.forEach((message, index) => {
      seen(message.time);
      if (message.type !== 'assistant' || !Array.isArray(message.content)) return;
      if (index === turn.length - 1 && isRecord(message.retry)) {
        this.retries.set(sessionId, errorMessage(message.retry.error));
      }
      let ordinal = 0;
      for (const part of message.content.filter(isRecord)) {
        if (part.type === 'text') {
          blocks.push({ key: `${textOr(message.id, '')}:${ordinal}`, text: textOr(part.text, '').slice(-OUTPUT_CHARS) });
          ordinal += 1;
        } else if (part.type === 'tool' && isRecord(part.state)) {
          seen(part.time);
          const step = toolStep(textOr(part.name, ''), part.state.input);
          if (part.state.status === 'running' || part.state.status === 'streaming') {
            this.tools.set(`${sessionId}:${textOr(part.id, '')}`, { sessionId, step });
          } else {
            this.lastStep = step;
          }
        }
      }
    });
    // The parent idles while a subagent works, and then its turn reads as empty.
    if (sessionId === this.rootId && blocks.length > 0) this.blocks = blocks.slice(-MAX_BLOCKS);
  }

  snapshot(): TaskSnapshot {
    const running = [...this.tools.values()].map((tool) => tool.step);
    // A subagent's own step says more than the call that started it.
    const step = running.filter((s) => s.tool !== 'subagent').at(-1) ?? running.at(-1);
    const retry = [...this.retries.values()].at(-1);
    return {
      state:
        this.permissions.size > 0
          ? 'waiting-permission'
          : this.forms.size > 0
            ? 'waiting-answer'
            : retry !== undefined
              ? 'retrying'
              : 'working',
      ...(retry ? { retryMessage: retry } : {}),
      ...(step ?? this.lastStep ? { step: step ?? this.lastStep } : {}),
      stepRunning: Boolean(step),
      output: this.blocks
        .map((block) => block.text)
        .filter((block) => block.trim())
        .join('\n\n')
        .slice(-OUTPUT_CHARS),
      lastActivityAt: this.lastActivityAt,
    };
  }

  /** A session stopped running, so nothing it had open still is. */
  private settle(sessionId: string): void {
    this.retries.delete(sessionId);
    for (const [key, tool] of this.tools) {
      if (tool.sessionId !== sessionId) continue;
      this.lastStep = tool.step;
      this.tools.delete(key);
    }
    forget(this.permissions, sessionId);
    forget(this.forms, sessionId);
  }

  private takeText({ type, data }: OpenCodeEvent): void {
    const key = `${textOr(data.assistantMessageID, '')}:${String(data.ordinal)}`;
    let block = this.blocks.find((b) => b.key === key);
    if (!block) {
      block = { key, text: '' };
      this.blocks = [...this.blocks, block].slice(-MAX_BLOCKS);
    }
    if (type === 'session.text.delta') block.text = (block.text + textOr(data.delta, '')).slice(-OUTPUT_CHARS);
    // The whole text, which corrects a delta counted twice around a reconnect.
    else if (type === 'session.text.ended') block.text = textOr(data.text, '').slice(-OUTPUT_CHARS);
  }
}
