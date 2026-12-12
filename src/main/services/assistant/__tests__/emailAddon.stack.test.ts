/**
 * Stack contract: the email add-on's settings (ADR 0031 §1, spec phase 9).
 *
 * Read-only. Runs `addon.sh list --json` and checks the `email` entry's `schema`: the names and
 * types of the settings Boundary sends through `configure`. The listing also holds the user's
 * account values (host, user, address, mailboxes), so only the `schema` object leaves
 * `readSchema`; the instances, the settings values and the whole entry are never passed to
 * `expect`, a log or an error message.
 *
 * With Email on and a stack that has the `status` command (v0.3.19, CR 0031 R1), it also runs
 * `addon.sh run email status` in a one-off email-indexer container that opens the index
 * read-only, and checks only that the output parses: account ids, counts and skip reasons never
 * reach `expect`.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { runAddonScriptPlain } from '../../addons/addonScript';
import { emailAvailable, emailStatusAvailable, readEmailFlags } from '../../addons/emailAddon';
import { emailStatusError, parseEmailStatus } from '../../addons/emailStatus';
import { probeStack, skipNote } from './stackHarness';
import { isRecord } from '../../../../shared/utils/isRecord';
import { localRunScript } from '../../stackHost/localScript';
import { localStackFiles } from '../../stackHost/localStackHost';

const probe = await probeStack();
const root = probe.ok ? probe.target.root : '';
const files = localStackFiles({ stackRoot: root, userContentRoot: () => `${root}/data` });
const ready = probe.ok && (await emailAvailable(files));
const statusReady = ready && (await emailStatusAvailable(files)) && (await readEmailFlags(files)).enabled;
const note = probe.ok && !ready ? ' (skipped: the stack tree does not offer the email add-on)' : skipNote(probe);

type Spec = Record<string, unknown>;
interface EmailSchema {
  settings: Record<string, Spec>;
  instances: { name: unknown; settings: Record<string, Spec> };
}

/** The `email` entry's `schema` and nothing else from the listing. Throws a message with no listing content. */
async function readSchema(): Promise<EmailSchema> {
  const outcome = await runAddonScriptPlain({ runScript: localRunScript(root), env: process.env, script: 'addon.sh', args: ['list', '--json'], timeoutMs: 60_000 });
  if (outcome.code !== 0) throw new Error(`addon.sh list exited with code ${outcome.code}`);
  let list: unknown;
  try {
    list = JSON.parse(outcome.stdout);
  } catch {
    throw new Error('addon.sh list did not print JSON');
  }
  const entry = Array.isArray(list) ? list.find((e) => isRecord(e) && e.shortId === 'email') : undefined;
  if (!isRecord(entry) || !isRecord(entry.schema)) throw new Error('addon.sh list has no email schema');
  const { settings, instances } = entry.schema;
  if (!isRecord(settings) || !isRecord(instances) || !isRecord(instances.settings)) {
    throw new Error('the email schema has no settings or instances');
  }
  return { settings: settings as Record<string, Spec>, instances: { name: instances.name, settings: instances.settings as Record<string, Spec> } };
}

describe.skipIf(!ready)(`Email add-on schema${note}`, () => {
  let schema: EmailSchema;

  beforeAll(async () => {
    schema = await readSchema();
  });

  it('names its instances accounts', () => {
    expect(schema.instances.name).toBe('accounts');
  });

  it('takes the per-account settings configure sends', () => {
    const s = schema.instances.settings;
    for (const name of ['host', 'port', 'security', 'user', 'address', 'mailboxes', 'password']) {
      expect(s, `account setting ${name}`).toHaveProperty(name);
    }
    expect(s.security.options).toEqual(expect.arrayContaining(['tls', 'starttls', 'plain']));
    expect(s.password.type).toBe('secret');
  });

  it('takes the add-on settings configure sends', () => {
    const s = schema.settings;
    expect(s.since?.type).toBe('date');
    expect(s.bodies, 'setting bodies').toBeDefined();
    expect(s.attachments, 'setting attachments').toBeDefined();
    expect(s.drafts?.flag).toBe('EMAIL_DRAFTS_ENABLED');
  });
});

describe.skipIf(!statusReady)(`Email add-on status${statusReady || !ready ? note : ' (skipped: Email is off or the stack has no status command)'}`, () => {
  it('prints one status object that parses', async () => {
    const outcome = await runAddonScriptPlain({
      runScript: localRunScript(root),
      env: process.env,
      script: 'addon.sh',
      args: ['run', 'email', 'status'],
      timeoutMs: 120_000,
    });
    // Only the exit code, the error name and whether it parsed leave this test.
    expect({ code: outcome.code, error: emailStatusError(outcome.stdout) }).toEqual({ code: 0, error: null });
    expect(parseEmailStatus(outcome.stdout) !== null).toBe(true);
  }, 180_000);
});
