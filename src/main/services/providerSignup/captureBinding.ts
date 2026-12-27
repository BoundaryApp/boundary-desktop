import { catalogEntry, type CatalogEntry, type CatalogProviderId } from '../../../shared/providerCatalog';
import { APP_NAME } from '../../../shared/buildIdentity';

export type CaptureBinding =
  | { ok: true; entry: CatalogEntry; captureId: string }
  | { ok: false; reason: string };

/** Hermes' id for a key handed to the viewer (`capture_` and 32 lowercase hex). */
const CAPTURE_ID = /^capture_[0-9a-f]{32}$/;

const NOT_VIEWER = `Only a key Hermes hands to ${APP_NAME} can be connected.`;
const NO_ID = "Hermes didn't say where it stored the key. Update the agent stack and try again.";
export const NO_RUN = `This chat isn't a sign-up ${APP_NAME} started, so the key can't be connected from here.`;

/** The host of an https URL; null for any other scheme or an unreadable URL. */
function hostOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.host : null;
  } catch {
    return null;
  }
}

/**
 * Whether a `vault.capture_secret` request can be connected as a catalog slot: it is for the
 * viewer, carries a well-formed capture id, comes from a recorded sign-up run, and names the
 * run's key on the run's key page host (exact host, port included). Checks run in that order,
 * so a capture outside any run never learns which provider it might match.
 */
export function bindCapture(
  req: { sessionId: string; name?: string; origin?: string; destination?: string; captureId?: string },
  deps: { runFor(ids: string[]): { catalogId: CatalogProviderId } | null; durableId(id: string): string }
): CaptureBinding {
  if (req.destination !== 'viewer') return { ok: false, reason: NOT_VIEWER };
  if (!req.captureId || !CAPTURE_ID.test(req.captureId)) return { ok: false, reason: NO_ID };

  const run = deps.runFor([req.sessionId, deps.durableId(req.sessionId)]);
  const entry = run ? catalogEntry(run.catalogId) : undefined;
  if (!entry) return { ok: false, reason: NO_RUN };

  const { envName, pageUrl } = entry.apiKey;
  if (req.name !== envName) {
    return { ok: false, reason: `${APP_NAME} expects ${entry.displayName}'s key as ${envName}, not ${req.name ?? ''}.` };
  }

  const keyHost = hostOf(pageUrl);
  const host = req.origin ? hostOf(req.origin) : null;
  if (!keyHost || host !== keyHost) {
    const shown = host ?? req.origin ?? '';
    return { ok: false, reason: `The key is on ${shown}, not on ${entry.displayName}'s key page at ${keyHost}.` };
  }

  return { ok: true, entry, captureId: req.captureId };
}
