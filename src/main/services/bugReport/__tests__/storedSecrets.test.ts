import { describe, expect, it, vi } from 'vitest';

const persistDebugLog = vi.fn();
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: (...args: unknown[]) => persistDebugLog(...args) }));
// The real sources read electron-store and the keychain; these tests pass their own.
vi.mock('../../assistant/assistantPaths', () => ({}));
vi.mock('../../stackHost/activeStack', () => ({ getStackFiles: vi.fn() }));
vi.mock('../../assistant/calendar/calendarStore', () => ({ decryptCalendarPassword: vi.fn(), listCalendarAccounts: vi.fn() }));
vi.mock('../../hostBridge/hostBridgeStore', () => ({ storedHostBridgeTokens: vi.fn() }));
vi.mock('../../inference/confidential/confidentialStore', () => ({}));
vi.mock('../../onboarding/OpenAiOnboardingStore', () => ({ storedApiKeys: vi.fn() }));
vi.mock('../../updates/feedKey', () => ({}));
vi.mock('../../hostBridge/credentialClientFiles', () => ({ currentCredentialClientTokens: async (): Promise<string[]> => [] }));
vi.mock('../../integrationKeys/integrationKeyStore', () => ({
  integrationKeySecretValues: async () => ['sk-integration-key', `bdk_${'P'.repeat(43)}`],
}));

const { storedSecretValues } = await import('../storedSecrets');
const { redactReportText } = await import('../redactReport');
const { getStackFiles } = await import('../../stackHost/activeStack');
const { createFakeStackFiles } = await import('../../stackHost/fakeStackFiles');

describe('storedSecretValues', () => {
  it('gathers every source once, dropping empties and local placeholder keys', async () => {
    const values = await storedSecretValues([
      { name: 'a', read: async () => ['key-one', null, '', ' key-two '] },
      { name: 'b', read: async () => ['key-one', 'ollama', 'lm-studio', undefined] },
    ]);
    expect(values.sort()).toEqual(['key-one', 'key-two']);
  });

  it('skips a source that throws and logs its name without the error text', async () => {
    const values = await storedSecretValues([
      { name: 'broken', read: async () => Promise.reject(new TypeError('value abc123 leaked')) },
      { name: 'fine', read: async () => ['key-three'] },
    ]);
    expect(values).toEqual(['key-three']);
    expect(persistDebugLog).toHaveBeenCalledWith('bug-report', 'secret source unreadable', {
      source: 'broken',
      error: 'TypeError',
    });
  });
});

describe('stored integration keys (ADR 0082 §5)', () => {
  it('masks a stored key and its placeholder', async () => {
    const values = await storedSecretValues();
    expect(values).toContain('sk-integration-key');
    expect(values).toContain(`bdk_${'P'.repeat(43)}`);
  });
});

describe('secrets in Hermes profile .env files', () => {
  // Made-up values, quoted as Hermes's save_env_value writes them.
  const files = createFakeStackFiles({
    'stack:.env': 'STACK_PASSWORD=stack-pass-1\n',
    'data:hermes/.env': '\uFEFF# Hermes secrets\nPROVIDER_API_KEY="pass \\"word\\" \\\\ #9" # set by hermes\n',
    'data:hermes/profiles/ana/.env': "export SERVICE_TOKEN='tok en #2' # note\nPLAIN=not-a-secret\n",
  });

  it('masks a value Hermes reads with escapes, comments and a BOM', async () => {
    vi.mocked(getStackFiles).mockReturnValue(files);
    const secrets = await storedSecretValues();
    expect(secrets).toEqual(expect.arrayContaining(['stack-pass-1', 'pass "word" \\ #9', 'tok en #2']));
    expect(secrets).not.toContain('not-a-secret');

    const report = 'provider said: bad key pass "word" \\ #9; service token tok en #2';
    const { text } = redactReportText(report, { home: '/Users/sam', host: 'sams-mac', user: 'sam', secrets });
    expect(text).not.toContain('pass "word"');
    expect(text).not.toContain('tok en #2');
    expect(text).toContain('[key]');
  });
});
