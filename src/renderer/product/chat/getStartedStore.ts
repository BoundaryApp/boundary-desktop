import { useCallback, useEffect, useRef, useState } from 'react';
import { BUILTIN_ASSISTANT_SLUG } from '../../../shared/types/hermesAgentTypes';
import { createStoredValue } from '../../lib/valueStore';
import { useStackCapability } from '../stackCapabilities';
import { useCalendarAccountList } from '../useCalendarAccounts';
import { useHostAccess } from '../useHostAccess';
import { useSavedLoginsChanged } from '../savedLoginsEvent';
import { useCodingFolders } from './codingFoldersStore';

// Whether the Get started list has gone for good, by Hide or by every row being done (first-run
// spec, phase 3). Only the renderer reads it, so localStorage is the store.

export const GET_STARTED_STORAGE_KEY = 'boundary:get-started-retired';

const retired = createStoredValue<boolean>(
  GET_STARTED_STORAGE_KEY,
  false,
  (value): value is boolean => typeof value === 'boolean'
);

export const useGetStartedRetired = retired.use;

export function retireGetStarted(): void {
  retired.set(true);
}

/** @internal Vitest only: read storage again on next use. */
export function resetGetStartedForTests(): void {
  retired.reset();
}

export type GetStartedId = 'calendar' | 'login' | 'access' | 'coding';

export interface GetStartedItem {
  id: GetStartedId;
  done: boolean;
}

/**
 * Whether the built-in agent has a saved login. Null until the first answer. The vault sends no
 * event, so this asks again when Settings changes a login. A failed check counts as none, so the
 * row stays.
 */
function useHasSavedLogin(): boolean | null {
  const [has, setHas] = useState<boolean | null>(null);
  const alive = useRef(true);
  const latest = useRef(0);
  const read = useCallback(async () => {
    const mine = ++latest.current;
    let next: boolean | null = null;
    try {
      const result = await window.electronAPI.hermesVault.listLogins({ agentSlug: BUILTIN_ASSISTANT_SLUG });
      if (result.success) next = result.logins.length > 0;
    } catch {
      // Same as an unsuccessful answer: keep what is known.
    }
    if (alive.current && mine === latest.current) setHas((known) => next ?? known ?? false);
  }, []);
  useEffect(() => {
    alive.current = true;
    void read();
    return () => {
      alive.current = false;
    };
  }, [read]);
  useSavedLoginsChanged(() => void read());
  return has;
}

/**
 * The rows this computer and stack can complete, each done from real state, or null until every
 * state has loaded. Computer access needs the host access feature; coding folders need a stack
 * on this computer that Boundary manages.
 */
export function useGetStartedItems(): GetStartedItem[] | null {
  const calendars = useCalendarAccountList();
  const hasLogin = useHasSavedLogin();
  const [access] = useHostAccess();
  const coding = useCodingFolders();
  const hostFolders = useStackCapability('hostFolders');

  if ((!calendars.accounts && !calendars.error) || hasLogin === null || !access || !coding.loaded) return null;

  const items: GetStartedItem[] = [
    { id: 'calendar', done: (calendars.accounts?.length ?? 0) > 0 },
    { id: 'login', done: hasLogin },
  ];
  if (access.available) items.push({ id: 'access', done: access.level !== 'off' });
  if (hostFolders && coding.managed) items.push({ id: 'coding', done: coding.grants.length > 0 });
  return items;
}
