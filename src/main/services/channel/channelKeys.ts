/**
 * The Ed25519 public keys (SPKI PEM) that may sign the update channel files: active, then spare.
 * They are never the confidential catalog's, since a signed file doesn't say what kind it is.
 * Written by `bun run channel:keys`. While the list is empty, the app fetches no channel file.
 */
export const CHANNEL_PUBLIC_KEYS: readonly string[] = [
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAUfAb4LUEG22AxlK5a/yp8NDkZQDG2587JZaS+rkuev4=
-----END PUBLIC KEY-----`,
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAtYqLSPRkqbSdOR7IgOwXRRbHmrsSjejCZeM8+tdczNQ=
-----END PUBLIC KEY-----`,
];
