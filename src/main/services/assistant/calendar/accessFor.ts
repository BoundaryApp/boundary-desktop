import type { CalendarAccess } from '../../../../shared/types/calendars';

/**
 * An agent's calendar access, `off` unless `access` holds the slug as its own key. Use this
 * wherever the slug comes from outside (a payload, a tool call), so a slug such as `constructor`
 * can't read an inherited `Object.prototype` member.
 */
export function accessFor(access: Readonly<Record<string, CalendarAccess>> | undefined, slug: string): CalendarAccess {
  return access && Object.hasOwn(access, slug) ? access[slug] : 'off';
}
