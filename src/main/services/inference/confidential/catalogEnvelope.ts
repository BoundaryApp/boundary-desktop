/**
 * Where the confidential catalog is published (ADR 0047 §4), and the signed file format it shares
 * with the update channel files. The app, the publish command and the release watch all open it here.
 */

/** The published catalog: one file on the public repository's rolling `update-feed` release. */
export const CATALOG_URL = 'https://github.com/BoundaryApp/boundary-desktop/releases/download/update-feed/confidential-catalog.json';

export { openEnvelope, verifySignature as verifyCatalogSignature } from '../../../signedEnvelope';
