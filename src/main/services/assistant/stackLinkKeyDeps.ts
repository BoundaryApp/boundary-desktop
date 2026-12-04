import { randomBytes } from 'node:crypto';
import {
  encryptToBase64,
  isOsEncryptionAvailable,
  tryDecryptFromBase64,
} from '../secrets/osEncryption';
import type { StackLinkKeyDeps } from '../stackHost/link/stackLinkKey';
import { getStoredStackLinkKey, setStoredStackLinkKey } from './AssistantStackStore';

/**
 * The OS keychain and the assistant-stack store behind `stackHost/link/stackLinkKey`, here so
 * stackHost doesn't import secrets.
 */
export const defaultStackLinkKeyDeps: StackLinkKeyDeps = {
  encryptionAvailable: isOsEncryptionAvailable,
  encrypt: encryptToBase64,
  decrypt: tryDecryptFromBase64,
  read: getStoredStackLinkKey,
  write: setStoredStackLinkKey,
  randomSeed: () => randomBytes(32),
};
