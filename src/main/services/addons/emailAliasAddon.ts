import type { AliasAccount, AliasServiceId } from '../../../shared/types/addons';
import { ALIAS_SERVICES } from '../../../shared/emailAlias';
import { isRecord } from '../../../shared/utils/isRecord';
import { textOr } from '../../../shared/utils/coerce';
import { readStackEnv } from '../assistant/stackEnv';
import type { StackFiles } from '../stackHost/types';
import { listInstanceSlugs, readInstanceJson } from './addonInstanceStore';
import { flagOn, readStackFile } from './addonScript';

// Email aliases (CR 0049 R1, stack v0.3.24): SimpleLogin and addy.io accounts the agent makes
// aliases on. The stack keeps each account in `addons/email-alias/instances/<slug>.json` and its key
// in `secrets/<slug>.api_key`. Boundary reads the settings and never the key.

const STORE = 'addons/email-alias';
const FLAG = 'EMAIL_ALIAS_ENABLED';

/** The stack tree has the add-on's manifest, with its flag and accounts, and `alias.sh`. */
export async function emailAliasAvailable(files: StackFiles): Promise<boolean> {
  const manifest = await readStackFile(files, `${STORE}/addon.json`);
  if (manifest === null || (await readStackFile(files, 'scripts/addon.sh')) === null) return false;
  if ((await readStackFile(files, 'scripts/alias.sh')) === null) return false;
  try {
    const m = JSON.parse(manifest) as unknown;
    return isRecord(m) && isRecord(m.builtin) && m.builtin.flag === FLAG && isRecord(m.instances);
  } catch {
    return false;
  }
}

/** `EMAIL_ALIAS_ENABLED` in the stack's `.env`, which `addon.sh enable` and `disable` write. */
export async function readEmailAliasEnabled(files: StackFiles): Promise<boolean> {
  return flagOn((await readStackEnv(files, 'stack', '.env'))[FLAG]);
}

const isService = (v: unknown): v is AliasServiceId => v === 'simplelogin' || v === 'addy';

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** Every connected account by name, whether or not the add-on is on. */
export async function readAliasAccounts(files: StackFiles): Promise<AliasAccount[]> {
  const read = async (slug: string): Promise<AliasAccount | null> => {
    const values = await readInstanceJson(files, STORE, slug);
    if (!values || !isService(values.service)) return null;
    // The stack stores no `url` for addy.io's hosted service when it was left out.
    const url = textOr(values.url, '').trim() || ALIAS_SERVICES[values.service].url;
    return { slug, service: values.service, host: hostOf(url), domain: textOr(values.domain, '').trim() };
  };
  const accounts = await Promise.all((await listInstanceSlugs(files, STORE)).map(read));
  return accounts.filter((a): a is AliasAccount => a !== null).sort((a, b) => a.slug.localeCompare(b.slug));
}
