#!/usr/bin/env bun
/**
 * Fails when the bundled confidential catalog's real providers differ from the published ones, so
 * a release doesn't ship content under a date apps already have. `bun run catalog:check`, before
 * each release.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCatalog } from '../../src/main/services/inference/confidential/catalog';
import { CATALOG_PUBLIC_KEYS } from '../../src/main/services/inference/confidential/catalogKeys';
import { catalogChanges, changeLine, publishedBody, sameContent } from './catalogPublishing';
import { downloadPublished, readPublished } from './publishedCatalog';
import { main } from './terminal';

await main(async () => {
  if (CATALOG_PUBLIC_KEYS.length === 0) {
    console.log('No catalog keys are pinned, so this build doesn’t read a published catalog.');
    return;
  }
  const file = await downloadPublished();
  const published = file === null ? 'missing' : readPublished(file, CATALOG_PUBLIC_KEYS);
  if (typeof published === 'string') throw new Error(`The published catalog is ${published}.`);
  const source: unknown = JSON.parse(readFileSync(join(import.meta.dirname, '../../resources/confidential/dev-catalog.json'), 'utf8'));
  const bundled = parseCatalog(JSON.parse(publishedBody(source, published.publishedAt).toString('utf8')));
  if (bundled.ok === false) throw new Error(bundled.error);
  if (sameContent(published, bundled.catalog)) {
    console.log(`The bundled catalog matches the one published ${published.publishedAt}.`);
    return;
  }
  for (const change of catalogChanges(published, bundled.catalog)) console.log(changeLine(change));
  throw new Error('The bundled catalog differs from the published one. Run bun run catalog:publish, then commit its date.');
});
