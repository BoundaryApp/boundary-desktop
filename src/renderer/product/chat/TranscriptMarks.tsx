import React, { createContext, useContext } from 'react';
import { useAuiState } from '@assistant-ui/store';
import { localDayKey } from '../../../shared/messageTime';
import { DayDivider } from './MessageActions';
import { messageTimeMs } from './messageMeta';

// Project moves and inference switches, drawn in the transcript where they happened
// (ADR 0024): before the first message newer than the mark, or after the last message.

export interface TranscriptMark {
  id: string;
  /** ISO time the mark was made. A mark without a readable time is not drawn. */
  at: string;
  text: string;
  className: string;
  /** Drawn in place of `text`, for a mark with controls (a turn's Undo line). */
  node?: React.ReactNode;
}

export interface PlacedMarks {
  /** Marks to draw above a message, by message id, oldest first. */
  before: ReadonlyMap<string, TranscriptMark[]>;
  /** Marks newer than every timed message. */
  atEnd: TranscriptMark[];
}

const NO_MARKS: PlacedMarks = { before: new Map(), atEnd: [] };

type TimedMessage = Parameters<typeof messageTimeMs>[0] & { id: string };

/**
 * Each message's id and time as one string, for a store selector that stays equal while a
 * reply streams. Messages without a time are left out.
 */
export function messageTimesKey(messages: readonly TimedMessage[]): string {
  return messages
    .flatMap((message) => {
      const ms = messageTimeMs(message);
      return ms == null ? [] : [`${ms} ${message.id}`];
    })
    .join('\n');
}

/**
 * Each timed message's role and time as one string, oldest first, for a store selector that
 * stays equal while a reply streams.
 */
export function turnTimesKey(messages: readonly (TimedMessage & { role: string })[]): string {
  return messages
    .flatMap((message) => {
      const ms = messageTimeMs(message);
      return ms == null ? [] : [`${ms} ${message.role}`];
    })
    .join('\n');
}

/** Each message's role and time, from a `turnTimesKey` string. */
export function parseTurnTimes(turnTimes: string): { role: string; ms: number }[] {
  return turnTimes
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(' ');
      return { role: line.slice(space + 1), ms: Number(line.slice(0, space)) };
    });
}

/** Each message's time and id, from a `messageTimesKey` string. */
export function parseMessageTimes(messageTimes: string): { ms: number; id: string }[] {
  return messageTimes
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(' ');
      return { ms: Number(line.slice(0, space)), id: line.slice(space + 1) };
    });
}

/** Puts each mark before the first message newer than it (messages as `messageTimesKey` lists them). */
export function placeTranscriptMarks(
  marks: readonly TranscriptMark[],
  messageTimes: string
): PlacedMarks {
  const timed = parseMessageTimes(messageTimes);
  const before = new Map<string, TranscriptMark[]>();
  const atEnd: TranscriptMark[] = [];
  const dated = marks
    .map((mark) => ({ mark, ms: Date.parse(mark.at) }))
    .filter((m) => Number.isFinite(m.ms))
    .sort((a, b) => a.ms - b.ms);
  for (const { mark, ms } of dated) {
    const next = timed.find((message) => message.ms > ms);
    if (!next) {
      atEnd.push(mark);
      continue;
    }
    const list = before.get(next.id) ?? [];
    list.push(mark);
    before.set(next.id, list);
  }
  return { before, atEnd };
}

/** Two placements as one: each message's marks from `a`, then from `b`. */
export function mergePlacedMarks(a: PlacedMarks, b: PlacedMarks): PlacedMarks {
  if (!b.before.size && !b.atEnd.length) return a;
  const before = new Map(a.before);
  for (const [id, marks] of b.before) before.set(id, [...(before.get(id) ?? []), ...marks]);
  return { before, atEnd: [...a.atEnd, ...b.atEnd] };
}

export const TranscriptMarksContext = createContext<PlacedMarks>(NO_MARKS);

const MarkLines: React.FC<{ marks: readonly TranscriptMark[] }> = ({ marks }) => (
  <>
    {marks.map((mark) => (
      <div key={mark.id} className={mark.className}>
        {mark.node ?? mark.text}
      </div>
    ))}
  </>
);

/**
 * At the top of a message: its day divider, with the marks placed before it. Marks from an
 * earlier day go above the divider, marks from the message's own day below it.
 */
export const DayDividerWithMarks: React.FC = () => {
  const { before } = useContext(TranscriptMarksContext);
  const id = useAuiState((s) => s.message.id);
  const ms = useAuiState((s) => messageTimeMs(s.message));
  const marks = before.get(id) ?? [];
  const day = ms == null ? null : localDayKey(ms);
  const earlier = marks.filter((mark) => localDayKey(Date.parse(mark.at)) !== day);
  const sameDay = marks.filter((mark) => localDayKey(Date.parse(mark.at)) === day);
  return (
    <>
      <MarkLines marks={earlier} />
      <DayDivider />
      <MarkLines marks={sameDay} />
    </>
  );
};

/** After the transcript: marks newer than every message. */
export const TranscriptMarksAtEnd: React.FC = () => (
  <MarkLines marks={useContext(TranscriptMarksContext).atEnd} />
);
