import { errorName } from '../../../../shared/utils/errorText';
import type { CatalogSource } from './catalogSource';
import type { ConfidentialService } from './confidentialService';

/**
 * Checks the added providers at launch, on the kept catalog when there is one, then keeps the
 * catalog fresh and the providers in step with it. Don't await it during start-up: a slow provider
 * must not hold up the window.
 */
export async function startConfidential(
  service: Pick<ConfidentialService, 'refreshLive' | 'recheckUnpinned' | 'catalogChanged' | 'publishState' | 'anyUnpinned'>,
  source: CatalogSource | null,
  log: (message: string, data: Record<string, unknown>) => void
): Promise<void> {
  const run = (work: Promise<void>): void => {
    work.catch((error: unknown) => log('refresh failed', { errorName: errorName(error) }));
  };
  if (!source) return run(service.refreshLive());
  await source.load();
  source.start({
    onChange: (previous, next) => run(service.catalogChanged(previous, next)),
    recheck: () => run(service.refreshLive()),
    recheckUnpinned: () => run(service.recheckUnpinned()),
    onNotices: () => run(service.publishState()),
    anyUnpinned: () => service.anyUnpinned(),
  });
}
