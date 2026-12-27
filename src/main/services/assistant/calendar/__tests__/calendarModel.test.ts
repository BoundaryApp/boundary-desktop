import { describe, expect, it } from 'vitest';
import {
  CALDAV_CHANGE_TOOLS,
  CALDAV_READ_TOOLS,
  calendarMcpEntry,
  calendarPasswordEnvKey,
  calendarPasswordProblem,
  calendarServerName,
  calendarSlug,
  isCalendarProvider,
  macCalendarMcpEntry,
  macCalendarUrlSets,
  calendarReadToolsEntries,
  normalizeCalendarUrl,
  toolsForAccess,
} from '../calendarModel';
import { MAC_CHANGE_TOOLS, MAC_READ_TOOLS } from '../macCalendarTools';

describe('calendarSlug', () => {
  it('lowercases and joins runs of other characters with one hyphen', () => {
    expect(calendarSlug('Personal')).toBe('personal');
    expect(calendarSlug('  Work & Family!! ')).toBe('work-family');
    expect(calendarSlug('Kids’ soccer 2026')).toBe('kids-soccer-2026');
  });

  it('is empty when the name has no letters or numbers', () => {
    expect(calendarSlug('—!?')).toBe('');
  });

  it('never starts with the bootstrap-owned caldav- prefix in its server name', () => {
    expect(calendarServerName(calendarSlug('caldav personal'))).toBe('calendar-caldav-personal');
  });
});

describe('isCalendarProvider', () => {
  it('accepts the CalDAV providers and not the Mac, which doesn’t connect over CalDAV', () => {
    for (const provider of ['icloud', 'fastmail', 'nextcloud', 'other']) expect(isCalendarProvider(provider)).toBe(true);
    expect(isCalendarProvider('mac')).toBe(false);
    expect(isCalendarProvider('constructor')).toBe(false);
  });
});

describe('calendarPasswordEnvKey', () => {
  it('uppercases the slug and turns hyphens into underscores', () => {
    expect(calendarPasswordEnvKey('work-family')).toBe('BOUNDARY_CALENDAR_WORK_FAMILY_PASSWORD');
  });
});

describe('normalizeCalendarUrl', () => {
  it('fills in a known provider', () => {
    expect(normalizeCalendarUrl('icloud', '')).toBe('https://caldav.icloud.com/');
  });

  it('adds https to a bare host and the DAV path for Nextcloud', () => {
    expect(normalizeCalendarUrl('nextcloud', 'cloud.example.com')).toBe(
      'https://cloud.example.com/remote.php/dav/'
    );
    expect(normalizeCalendarUrl('other', 'dav.example.com:5232')).toBe('https://dav.example.com:5232/');
  });

  it('keeps a full URL and rejects other schemes', () => {
    expect(normalizeCalendarUrl('other', 'http://radicale.local:5232/sam/')).toBe(
      'http://radicale.local:5232/sam/'
    );
    expect(normalizeCalendarUrl('other', 'ftp://example.com')).toBe('');
    expect(normalizeCalendarUrl('other', '')).toBe('');
  });
});

describe('calendarMcpEntry', () => {
  it('names the password env key instead of carrying the password', () => {
    const entry = calendarMcpEntry({
      slug: 'personal',
      url: 'https://caldav.icloud.com/',
      username: 'sam@example.com',
      access: 'read',
      cronFence: 'fenced',
      readTools: false,
    });
    expect(entry).toMatchObject({
      url: 'http://caldav-mcp:8080/mcp',
      trust: 'untrusted',
      cron_fence: 'fenced',
      headers: {
        'X-Caldav-Url': 'https://caldav.icloud.com/',
        'X-Caldav-Username': 'sam@example.com',
        'X-Caldav-Password': '${BOUNDARY_CALENDAR_PERSONAL_PASSWORD}',
      },
      tools: { include: [...CALDAV_READ_TOOLS] },
    });
    // Hermes v1.0.0 deprecates connect_timeout, so the entry takes Hermes's 60 s default.
    expect(entry).not.toHaveProperty('connect_timeout');
  });

  it('carries the cron fence mark it is given (CR 0036 R3)', () => {
    const entry = calendarMcpEntry({ slug: 'p', url: 'https://x/', username: 'u', access: 'read', cronFence: 'allowed', readTools: false });
    expect(entry.cron_fence).toBe('allowed');
  });

  it('includes the change tools only for change access', () => {
    expect(toolsForAccess('read')).toEqual([...CALDAV_READ_TOOLS]);
    expect(toolsForAccess('change')).toEqual([...CALDAV_READ_TOOLS, ...CALDAV_CHANGE_TOOLS]);
    expect(toolsForAccess('off')).toEqual([]);
  });
});

describe('read_tools on calendar entries (CR 0059 R1)', () => {
  const caldav = (access: 'read' | 'change', readTools: boolean) =>
    calendarMcpEntry({ slug: 'personal', url: 'https://x/', username: 'u', access, cronFence: 'fenced', readTools });

  it('lists caldav-mcp’s read tools on a stack with the overlay, whatever the access', () => {
    expect(caldav('read', true).read_tools).toEqual([...CALDAV_READ_TOOLS]);
    expect(caldav('change', true).read_tools).toEqual([...CALDAV_READ_TOOLS]);
    for (const tool of CALDAV_CHANGE_TOOLS) expect(caldav('change', true).read_tools).not.toContain(tool);
  });

  it('lists the bridge’s read tools on calendar-mac, never a change tool', () => {
    const entry = macCalendarMcpEntry({ mcpPort: 47001, access: 'change', readTools: true });
    expect(entry.read_tools).toEqual([...MAC_READ_TOOLS]);
    for (const tool of MAC_CHANGE_TOOLS) expect(entry.read_tools).not.toContain(tool);
  });

  it('leaves the key out on an older stack', () => {
    expect(caldav('change', false)).not.toHaveProperty('read_tools');
    expect(macCalendarMcpEntry({ mcpPort: 47001, access: 'read', readTools: false })).not.toHaveProperty('read_tools');
  });

  it('names only the calendar entries a profile has, for the settings apply', () => {
    expect(
      calendarReadToolsEntries({
        'calendar-mac': { url: 'http://host.docker.internal:47001/calendar' },
        'calendar-work': { url: 'http://caldav-mcp:8080/mcp' },
        'boundary-host': { url: 'http://host.docker.internal:47001/mcp' },
        'calendar-': { url: 'x' },
        'calendar-broken': 'not an entry',
      })
    ).toEqual([
      ['mcp_servers.calendar-mac.read_tools', [...MAC_READ_TOOLS]],
      ['mcp_servers.calendar-work.read_tools', [...CALDAV_READ_TOOLS]],
    ]);
    expect(calendarReadToolsEntries(undefined)).toEqual([]);
    expect(calendarReadToolsEntries(['calendar-mac'])).toEqual([]);
  });
});

describe('calendarPasswordProblem', () => {
  it('accepts app passwords and other symbols both Hermes readers keep', () => {
    expect(calendarPasswordProblem('abcd-efgh-ijkl-mnop')).toBeNull();
    expect(calendarPasswordProblem('Ab1-_.@%+=:,/!&*()[]{}<>?~^|;`')).toBeNull();
  });

  it('refuses characters Hermes would change', () => {
    for (const pw of ['has space', "it's", 'a"b', 'back\\slash', 'hash#tag', 'dollar$sign']) {
      expect(calendarPasswordProblem(pw)).toMatch(/app password/);
    }
    expect(calendarPasswordProblem('')).toBe('Enter the password.');
  });
});

describe('the calendar-mac entry', () => {
  it('uses the stack settings for an app-hosted server', () => {
    const entry = macCalendarMcpEntry({ mcpPort: 47001, access: 'read', readTools: false });
    expect(entry).toMatchObject({ keepalive_interval: 15, parked_retry_interval: 15 });
    // Hermes v1.0.0 deprecates connect_timeout; its default is the 60 s Boundary used to write.
    expect(entry).not.toHaveProperty('connect_timeout');
  });

  it('is always fenced from cron (CR 0036 R2)', () => {
    expect(macCalendarMcpEntry({ mcpPort: 47001, access: 'change', readTools: false }).cron_fence).toBe('fenced');
  });

  it('re-applies the url and the reconnect settings when the bridge moves', () => {
    expect(macCalendarUrlSets(47011)).toEqual([
      ['mcp_servers.calendar-mac.url', 'http://host.docker.internal:47011/calendar'],
      ['mcp_servers.calendar-mac.keepalive_interval', '15'],
      ['mcp_servers.calendar-mac.parked_retry_interval', '15'],
      ['mcp_servers.calendar-mac.cron_fence', 'fenced'],
    ]);
  });
});
