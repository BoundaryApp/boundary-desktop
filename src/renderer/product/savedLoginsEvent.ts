import { createAppEvent } from '../lib/appEvent';

const savedLoginsChanged = createAppEvent<null>('boundary:saved-logins-changed');

/** Settings added, replaced or removed a login in an agent's vault, which sends no event itself. */
export const announceSavedLoginsChanged = (): void => savedLoginsChanged.send(null);

export const useSavedLoginsChanged = savedLoginsChanged.useListener;
