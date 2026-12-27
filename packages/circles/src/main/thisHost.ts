const IS_MAC = process.platform === 'darwin';

/** How messages name the computer Circles runs on. */
export const THIS_HOST = IS_MAC ? 'this Mac' : 'this computer';

/** `THIS_HOST` at the start of a sentence. */
export const THIS_HOST_TITLE = IS_MAC ? 'This Mac' : 'This computer';

/** What encrypts stored keys, at the start of a sentence. */
export const HOST_KEYCHAIN_TITLE = IS_MAC ? 'This Mac’s keychain' : 'Your system keychain';
