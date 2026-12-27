/**
 * The Ed25519 public keys (SPKI PEM) that may sign the published confidential catalog: active,
 * then spare. Written by `bun run catalog:keys`. While the list is empty, the app uses its bundled
 * catalog and never fetches one.
 */
export const CATALOG_PUBLIC_KEYS: readonly string[] = [
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAXRXYfTBHuNCNWgbtQuaaeaWjUS/G/K8iQIiZEhIFxO8=
-----END PUBLIC KEY-----`,
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAiqnocUeaqRHKubAepJmnuOHfg8F0xsoaS7bPbl57Dqk=
-----END PUBLIC KEY-----`,
];
