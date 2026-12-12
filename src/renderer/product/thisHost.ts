import type { HostNoun } from '../../shared/hostRunLabel';

/** How copy about host access names the computer the app runs on. */
export const THIS_HOST: HostNoun =
  typeof navigator !== 'undefined' && navigator.userAgent.includes('Macintosh') ? 'this Mac' : 'this computer';

/** `THIS_HOST` at the start of a sentence or label. */
export const THIS_HOST_TITLE = THIS_HOST === 'this Mac' ? 'This Mac' : 'This computer';
