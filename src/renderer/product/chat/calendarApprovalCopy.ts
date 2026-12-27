import type { HermesApprovalMcpCall } from '../../../shared/types/hermesChat';

/**
 * The calendar approval card (docs/calendar-ux-study/spec.md, Phase 2 item 2 and Phase 7 item 1).
 * Boundary names its calendar MCP entries `calendar-<slug>`, and caldav-mcp's write tools take the
 * arguments below. The Mac's `calendar-mac` entry takes the same ones plus `span` on the tools
 * that touch an existing event; `span` on any other calendar server gets the generic card, since
 * caldav-mcp has no such argument. Anything else, including an argument this table doesn't list,
 * gets the generic card.
 */

const CALENDAR_SERVER_PREFIX = 'calendar-';

interface ToolCopy {
  /** Kicker: "Add an event". */
  action: string;
  once: string;
  deny: string;
  args: readonly string[];
  /** Touches an existing event, so on `calendar-mac` it takes `span` (default "this"). */
  span?: true;
  /**
   * A read. Hermes v1.0.0 asks before every tool on a `trust: untrusted` entry, reads included.
   * From stack v0.3.24 Boundary lists the reads in the entry's `read_tools` and they don't ask
   * (CR 0059 R1); this card is for older stacks. It also offers Allow this session and Always allow.
   */
  read?: true;
}

/** The read tools' card text: what the agent wants to look at. Their arguments are the Mac's. */
const READ = (action: string, args: readonly string[]): ToolCopy => ({
  action,
  once: 'Allow',
  deny: 'Don’t allow',
  args,
  read: true,
});

const TOOLS: Record<string, ToolCopy> = {
  caldav_create_event: {
    action: 'Add an event',
    once: 'Add event',
    deny: 'Don’t add',
    args: [
      'summary',
      'start',
      'end',
      'calendar_name',
      'location',
      'description',
      'categories',
      'priority',
      'rrule',
      'attendees',
    ],
  },
  caldav_update_event: {
    action: 'Change an event',
    once: 'Change event',
    deny: 'Don’t change',
    args: ['uid', 'summary', 'start', 'end', 'calendar_name', 'location', 'description'],
    span: true,
  },
  caldav_delete_event: {
    action: 'Delete an event',
    once: 'Delete event',
    deny: 'Don’t delete',
    args: ['uid', 'calendar_name'],
    span: true,
  },
  caldav_move_event: {
    action: 'Move an event',
    once: 'Move event',
    deny: 'Don’t move',
    args: ['uid', 'target_calendar', 'source_calendar'],
    span: true,
  },
  caldav_add_attendee: {
    action: 'Invite someone',
    once: 'Invite',
    deny: 'Don’t invite',
    args: ['uid', 'email', 'calendar_name', 'role'],
  },
  caldav_remove_attendee: {
    action: 'Remove someone from an event',
    once: 'Remove',
    deny: 'Don’t remove',
    args: ['uid', 'email', 'calendar_name'],
  },
  caldav_list_calendars: READ('See which calendars there are', []),
  caldav_get_events: READ('Read events', ['calendar_name', 'start', 'end']),
  caldav_get_today_events: READ('Read today’s events', ['calendar_name']),
  caldav_get_week_events: READ('Read this week’s events', ['calendar_name']),
  caldav_get_event_by_uid: READ('Read an event', ['uid', 'calendar_name']),
  caldav_search_events: READ('Search events', ['query', 'calendar_name']),
  caldav_get_freebusy: READ('Check when you’re free', ['start', 'end', 'calendar_name']),
  caldav_list_attendees: READ('See who’s invited', ['uid', 'calendar_name']),
};

export interface CalendarApprovalRow {
  label: string;
  value: string;
  mono?: boolean;
}

export interface CalendarApprovalCopy {
  kicker: string;
  title: string | null;
  rows: CalendarApprovalRow[];
  once: string;
  deny: string;
  /** A read, whose card also offers Allow this session and Always allow. */
  read: boolean;
}

/** The Always allow confirmation for a calendar read: Hermes remembers it per calendar and tool. */
export function calendarAlwaysDescription(): string {
  return 'The agent won’t ask again before it does this with this calendar account, in this chat or later ones.';
}

export function calendarSlugFromServer(server: string): string | null {
  return server.startsWith(CALENDAR_SERVER_PREFIX) ? server.slice(CALENDAR_SERVER_PREFIX.length) || null : null;
}

/** The Mac account's fixed slug and name (calendarModel.ts). */
const MAC_SLUG = 'mac';
const MAC_NAME = 'This Mac';

/**
 * Which occurrences of a recurring event the change touches. On `calendar-mac` update, delete and
 * move the line always shows; a missing `span` reads as the tool's default, this occurrence.
 */
const SPAN_TEXT: Record<string, string> = {
  this: 'Only this occurrence',
  future: 'This and future occurrences',
};

/** "personal-2" → "Personal 2", for when the account list isn't loaded. */
export function accountNameFromSlug(slug: string): string {
  if (slug === MAC_SLUG) return MAC_NAME;
  const words = slug.split('-').filter(Boolean).join(' ');
  return words ? words[0].toUpperCase() + words.slice(1) : slug;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

function parseWhen(value: string): { date: Date; allDay: boolean } | null {
  if (DATE_ONLY.test(value)) {
    const [y, m, d] = value.split('-').map(Number);
    return { date: new Date(y, m - 1, d), allDay: true };
  }
  if (!LOCAL_DATE_TIME.test(value)) return null;
  // caldav-mcp reads a time without an offset in the Mac's zone (spec Phase 0, S7), as JS does.
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : { date, allDay: false };
}

function dayLabel(date: Date): string {
  return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function timeLabel(date: Date): string {
  return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** "Fri, Oct 23, 11:00 AM – 11:30 AM". Text the card can't read is shown as sent. */
export function formatEventTime(start: string, end: string): string {
  const s = parseWhen(start);
  if (!s) return end ? `${start} – ${end}` : start;
  const e = end ? parseWhen(end) : null;
  if (s.allDay) {
    if (!e || !e.allDay) return `${dayLabel(s.date)}, all day`;
    // An all-day end date is exclusive in iCalendar.
    const last = new Date(e.date.getFullYear(), e.date.getMonth(), e.date.getDate() - 1);
    return last.getTime() > s.date.getTime()
      ? `${dayLabel(s.date)} – ${dayLabel(last)}, all day`
      : `${dayLabel(s.date)}, all day`;
  }
  if (!e) return end ? `${dayLabel(s.date)}, ${timeLabel(s.date)} – ${end}` : `${dayLabel(s.date)}, ${timeLabel(s.date)}`;
  if (e.date.toDateString() === s.date.toDateString()) {
    return `${dayLabel(s.date)}, ${timeLabel(s.date)} – ${timeLabel(e.date)}`;
  }
  return `${dayLabel(s.date)}, ${timeLabel(s.date)} – ${dayLabel(e.date)}, ${timeLabel(e.date)}`;
}

const NOTES_MAX = 280;

/**
 * The card's text for a calendar read or write, or null when the generic card should show: not a
 * calendar server, an unknown tool, or arguments the table doesn't know.
 */
export function calendarApprovalCopy(
  mcp: HermesApprovalMcpCall | undefined,
  accountName?: string | null
): CalendarApprovalCopy | null {
  if (!mcp) return null;
  const slug = calendarSlugFromServer(mcp.server);
  const tool = TOOLS[mcp.tool];
  if (!slug || !tool || !mcp.arguments) return null;
  const takesSpan = slug === MAC_SLUG && tool.span === true;
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(mcp.arguments)) {
    if (!tool.args.includes(key) && !(key === 'span' && takesSpan)) return null;
    if (value === null || value === undefined || value === '') continue;
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    args[key] = String(value).trim();
  }
  if (args.span !== undefined && !Object.hasOwn(SPAN_TEXT, args.span)) return null;

  const account = accountName?.trim() || accountNameFromSlug(slug);
  const rows: CalendarApprovalRow[] = [];
  const add = (label: string, value: string | undefined, mono = false) => {
    if (value) rows.push({ label, value, ...(mono ? { mono } : {}) });
  };

  if (args.start || args.end) {
    const when = args.start ? formatEventTime(args.start, args.end ?? '') : `Ends ${formatEventTime(args.end, '')}`;
    add(mcp.tool === 'caldav_update_event' ? 'New time' : tool.read ? 'Between' : 'When', when);
  }
  // "Personal › Work", as the account card and the mock name them.
  const inAccount = (calendar: string | undefined) => (calendar ? `${account} › ${calendar}` : account);
  if (mcp.tool === 'caldav_move_event') {
    add('From', inAccount(args.source_calendar));
    add('To', inAccount(args.target_calendar));
  } else {
    add('Calendar', inAccount(args.calendar_name));
  }
  if (takesSpan) add('Applies to', SPAN_TEXT[args.span ?? 'this']);
  add('Search for', args.query);
  add('Where', args.location);
  add(mcp.tool === 'caldav_remove_attendee' ? 'Remove' : 'Invite', args.email);
  add('Guests', args.attendees);
  add('Repeats', args.rrule, true);
  add('Tags', args.categories);
  add('Priority', args.priority);
  add('Role', args.role);
  if (args.description) {
    add('Notes', args.description.length > NOTES_MAX ? `${args.description.slice(0, NOTES_MAX)}…` : args.description);
  }
  // Only the UID names the event for changes, deletes and moves.
  add('Event', args.uid, true);

  const title =
    mcp.tool === 'caldav_update_event' && args.summary ? `Rename to “${args.summary}”` : args.summary || null;

  return {
    kicker: tool.action,
    title,
    rows,
    once: tool.once,
    deny: tool.deny,
    read: tool.read === true,
  };
}
