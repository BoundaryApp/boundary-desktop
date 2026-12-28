/** Host API: Boundary's config store, OS-encrypted storage and secret redaction. Re-exports only. */
export { createConfigStore } from '../configStore';
export {
  encryptToBase64,
  isOsEncryptionAvailable,
  tryDecryptFromBase64,
} from '../services/secrets/osEncryption';
export { redactSecrets } from '../services/secrets/redact';
