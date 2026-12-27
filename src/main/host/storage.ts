/** Host API: Boundary's config store, OS-encrypted storage and secret redaction. Re-exports only. */
export { createConfigStore } from '../configStore';
export {
  decryptFromBase64,
  encryptToBase64,
  isOsEncryptionAvailable,
  replaceCiphertext,
  tryDecryptFromBase64,
} from '../services/secrets/osEncryption';
export { redactSecrets } from '../services/secrets/redact';
