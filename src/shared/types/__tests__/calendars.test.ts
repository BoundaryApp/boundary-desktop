import { describe, expect, it } from 'vitest';
import { defaultTickedCalendarIds, type MacCalendarSummary } from '../calendars';

const calendar = (id: string, kind: MacCalendarSummary['kind']): MacCalendarSummary => ({
  id,
  title: id,
  color: '#336699',
  source: 'iCloud',
  kind,
  writable: kind !== 'birthdays' && kind !== 'subscribed',
});

describe('defaultTickedCalendarIds', () => {
  it('ticks every calendar except Birthdays and subscribed ones, in the Mac’s order', () => {
    const calendars = [
      calendar('a', 'icloud'),
      calendar('b', 'birthdays'),
      calendar('c', 'subscribed'),
      calendar('d', 'caldav'),
      calendar('e', 'local'),
    ];
    expect(defaultTickedCalendarIds(calendars)).toEqual(['a', 'd', 'e']);
  });

  it('ticks nothing when the Mac lists no calendars', () => {
    expect(defaultTickedCalendarIds([])).toEqual([]);
  });
});
