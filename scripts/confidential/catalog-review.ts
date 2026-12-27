#!/usr/bin/env bun
/**
 * Prints what a person has to judge before the catalog pins Privatemode's current release: whether
 * the manifest it serves is the one on its GitHub release, what changed since the last manifest in
 * `privatemode-manifests/`, and the hashes to pin. `bun run catalog:review [--save]`; `--save`
 * keeps the manifest there under its release tag. Uses public files only.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { MANIFEST_URL, hardwareSha256Of } from '../../src/main/services/inference/confidential/privatemode/privatemodeAttestation';
import { changeLine, compareManifests, sha256 } from './catalogPublishing';
import { download } from './publishedCatalog';
import { main } from './terminal';

const RELEASE_URL = 'https://api.github.com/repos/edgelesssys/privatemode-public/releases/latest';
const SAVED = join(import.meta.dirname, 'privatemode-manifests');

async function required(url: string): Promise<Uint8Array> {
  const bytes = await download(url);
  if (bytes === null) throw new Error(`${url} isn’t there.`);
  return bytes;
}

const parse = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));
const list = (items: string[]): string => (items.length > 0 ? items.map((item) => JSON.stringify(item)).join(', ') : 'none');

await main(async () => {
  const { values } = parseArgs({ options: { save: { type: 'boolean', default: false } } });
  const served = await required(MANIFEST_URL);
  const release = parse(await required(RELEASE_URL)) as { tag_name: string; assets: { name: string; browser_download_url: string }[] };
  const tag = release.tag_name;
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`The latest release has an unexpected tag: ${JSON.stringify(tag)}`);
  const asset = release.assets.find(({ name }) => name === 'manifest.json');
  if (!asset) throw new Error(`Release ${tag} has no manifest.json.`);
  const matches = Buffer.from(served).equals(await required(asset.browser_download_url));
  console.log(`Release: ${tag}`);
  console.log(`Served manifest is the release's file: ${matches ? 'yes' : 'NO'}`);

  const newest = readdirSync(SAVED)
    .filter((name) => name.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .at(-1);
  if (!newest) throw new Error('privatemode-manifests/ is empty.');
  const { hardware, workloadsAdded, workloadsRemoved } = compareManifests(parse(readFileSync(join(SAVED, newest))), parse(served));
  console.log(`Compared with ${newest}:`);
  console.log(hardware.length === 0 ? '  Hardware settings: no changes' : `  Hardware settings:\n${hardware.map((change) => `    ${changeLine(change)}`).join('\n')}`);
  console.log(`  Workloads added: ${list(workloadsAdded)}`);
  console.log(`  Workloads removed: ${list(workloadsRemoved)}`);
  console.log(`manifestSha256 ${sha256(served)}`);
  console.log(`hardwareSha256 ${hardwareSha256Of(parse(served))}`);

  if (!matches) throw new Error('Don’t pin this manifest: it isn’t the release’s file.');
  if (values.save) {
    writeFileSync(join(SAVED, `${tag}.json`), served);
    console.log(`Saved privatemode-manifests/${tag}.json`);
  }
});
