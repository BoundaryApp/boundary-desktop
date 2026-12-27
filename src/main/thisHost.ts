import { fileManagerName, hostNoun, trashName } from '../shared/hostRunLabel';

/**
 * How main's messages name the computer the app runs on. The renderer has its own copy in
 * `product/thisHost.ts`, because each process learns its platform differently.
 */
export const THIS_HOST = hostNoun(process.platform === 'darwin');

/** `THIS_HOST` at the start of a sentence. */
export const THIS_HOST_TITLE = process.platform === 'darwin' ? 'This Mac' : 'This computer';

/** Where deleted files wait, after "the". */
export const TRASH = trashName(process.platform === 'win32');

/** The app that shows files, for "Show in …". */
export const FILE_MANAGER = fileManagerName(
  process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'other'
);
