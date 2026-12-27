#!/usr/bin/env bun
/**
 * Compares the manifest Privatemode serves with the published catalog's pins, and fails when the
 * release hasn't been reviewed. `bun run privatemode:watch`; a scheduled workflow runs it. Uses
 * public files only and changes nothing.
 */
import { CATALOG_PUBLIC_KEYS } from '../../src/main/services/inference/confidential/catalogKeys';
import { MANIFEST_URL } from '../../src/main/services/inference/confidential/privatemode/privatemodeAttestation';
import { errorLine, threeTries, watchResult } from './privatemodeWatch';
import { download, downloadPublished } from './publishedCatalog';

function fail(reason: string): void {
  console.log(errorLine(reason));
  process.exitCode = 1;
}

if (CATALOG_PUBLIC_KEYS.length === 0) {
  console.log('No catalog keys are pinned, so there is no published catalog to compare with.');
} else {
  const [manifest, envelope] = await Promise.all([threeTries(() => download(MANIFEST_URL)), threeTries(downloadPublished)]);
  if (manifest === null || envelope === null) {
    fail('Couldn’t check Privatemode');
  } else {
    const { ok, title } = watchResult(manifest, envelope, CATALOG_PUBLIC_KEYS);
    if (ok) console.log(title);
    else fail(title);
  }
}
