import { describe, expect, it, vi } from 'vitest';
import type { ApprovalOutcome } from '../approvals';
import { CANCELLED_AT_PASSWORD_TEXT, executeHostTool, hostRunResultText, notificationFailureMessage, type HostToolDeps } from '../hostTools';
import { HOST_TOOLS, hostRunSystemSentence } from '../toolCatalog';
import { ELEVATED_RUNS_CHECKED, type SystemRun } from '../hostRunSystem';
import type { HostRunResult } from '../hostRunner';
import type { Prediction } from '../hostRunPredict';
import type { SystemRunResult } from '../hostRunSystemRunner';

const NOW = Date.parse('2026-10-08T12:00:00Z');

function deps(overrides: Partial<HostToolDeps> & { outcome?: ApprovalOutcome; grants?: string[] } = {}): HostToolDeps {
  const { outcome = 'allow', grants = [], ...rest } = overrides;
  const held = new Set(grants);
  return {
    hasGrant: vi.fn((capability: string, resource = '*') => held.has(`${capability}:${resource}`) || held.has(`${capability}:*`)),
    addGrant: vi.fn((capability: string, resource = '*') => {
      held.add(`${capability}:${resource}`);
    }),
    requestApproval: vi.fn(async () => outcome),
    showNotification: vi.fn(async () => 'shown' as const),
    openExternal: vi.fn(async () => undefined),
    readClipboard: vi.fn(async () => 'copied text'),
    writeClipboard: vi.fn(),
    pickFiles: vi.fn(async () => ['/Users/me/data/report.csv']),
    chooseSavePath: vi.fn(async () => '/Users/me/Downloads/notes.md'),
    watchTurnStop: () => ({ stopped: () => false, onStop: () => () => undefined, end: () => undefined }),
    fileSize: vi.fn(async () => 12),
    readFile: vi.fn(async () => Buffer.from('a,b\n1,2\n')),
    writeFile: vi.fn(async () => undefined),
    now: () => NOW,
    calendarConnected: vi.fn(() => false),
    recordSignupReport: vi.fn(() => 'recorded' as const),
    stepPlansOn: vi.fn(() => true),
    reportStep: vi.fn(() => ({ ok: true as const })),
    agentApp: {
      check: vi.fn(async () => ({ ok: true as const })),
      status: vi.fn(async () => ({ version: '1.2.3', screen: { view: 'chat', sheet: null } })),
      problems: vi.fn(() => [{ ts: 't', area: 'startup', message: 'load failed' }]),
    },
    hostRun: {
      refusal: vi.fn(() => null),
      home: () => '/Users/me',
      isFolder: vi.fn(async () => true),
      realCwd: vi.fn(async (c: string): Promise<string | null> => c),
      denyPaths: vi.fn(() => ['/deny']),
      predict: vi.fn(async (): Promise<Prediction> => ({ kind: 'read' })),
      run: vi.fn(async () => ({
        exitCode: 0,
        stdout: 'out\n',
        stderr: '',
        truncated: false,
        timedOut: false,
        helper: null,
        durationMs: 12,
      })),
      platform: 'darwin',
      classifySystem: vi.fn(async (): Promise<SystemRun | null> => null),
      runSystem: vi.fn(async () => ({
        exitCode: 0,
        stdout: 'ok\n',
        stderr: '',
        truncated: false,
        timedOut: false,
        helper: null,
        durationMs: 5,
        auth: 'ran' as const,
        elevated: false,
      })),
      elevatedRuns: false,
      consequenceDeps: () => ({
        home: '/Users/me',
        size: async () => 3,
        volumeOf: async (p: string) =>
          p.startsWith('/Volumes/home')
            ? { mountPoint: '/Volumes/home', fsType: 'smbfs', network: true, dev: 2 }
            : { mountPoint: '/', fsType: 'apfs', network: false, dev: 1 },
      }),
    },
    changes: {
      available: vi.fn(() => true),
      claim: vi.fn(() => null),
      restore: { keep: vi.fn(async () => ({ ok: true as const, kept: [], copiedBytes: 0 })) },
      begin: vi.fn(async () => undefined),
      finish: vi.fn(async (id: string) => ({ id }) as never),
      discard: vi.fn(async () => undefined),
      resolvePath: vi.fn(async (p: string) => p),
      newId: () => 'id1',
    },
    audit: vi.fn(),
    agentName: () => 'Hermes',
    ...rest,
  };
}

const textOf = (result: { content: Array<{ text: string }> }) => result.content[0].text;

describe('host_run description', () => {
  it('names sudo as handed back until the root runs are checked, and as running after the dialog once they are', () => {
    const off = hostRunSystemSentence(false);
    expect(off).toMatch(/`launchctl`, `diskutil`, `tmutil`, `defaults` and `tccutil` show the user a card and run once/);
    expect(off).toMatch(/`sudo`, AppleScript.*handed back/);
    expect(off).not.toMatch(/password/);
    const on = hostRunSystemSentence(true);
    expect(on).toMatch(/`sudo`, `launchctl`.*run once they agree; `sudo` also asks for their password/);
    expect(on).toMatch(/AppleScript, Shortcuts and `security` are handed back/);
  });

  it('the catalog uses the sentence for the current flag', () => {
    const description = HOST_TOOLS.find((t) => t.name === 'host_run')!.description;
    expect(description).toContain(hostRunSystemSentence(ELEVATED_RUNS_CHECKED));
  });
});

describe('executeHostTool', () => {
  it('has a handler for every tool in the catalog, and only those', async () => {
    for (const { name } of HOST_TOOLS) {
      expect(textOf(await executeHostTool(name, {}, deps()))).not.toMatch(/Unknown tool/);
    }
    expect(textOf(await executeHostTool('run_shell', {}, deps()))).toBe('Unknown tool: run_shell');
  });

  it('answers with an error and audits it when a tool throws outside its own handling', async () => {
    const d = deps({
      hasGrant: vi.fn(() => {
        throw new Error('store unreadable');
      }),
    });
    const result = await executeHostTool('desktop_notification', { title: 'Hi' }, d);
    expect(result.isError).toBe(true);
    expect(d.audit).toHaveBeenCalledWith({ tool: 'desktop_notification', decision: 'error', args: {}, outcome: 'store unreadable' });
  });
});

describe('desktop_notification', () => {
  it('asks first, shows the notification on allow, and audits it', async () => {
    const d = deps();
    const result = await executeHostTool('desktop_notification', { title: ' Build done ', body: 'All green' }, d);
    expect(result.isError).toBeUndefined();
    expect(d.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ capability: 'notify', detail: 'Build done\nAll green', alwaysDescription: expect.any(String) })
    );
    expect(d.showNotification).toHaveBeenCalledWith('Build done', 'All green');
    expect(d.audit).toHaveBeenCalledWith({
      tool: 'desktop_notification',
      decision: 'allowed',
      args: { title: 'Build done', body: 'All green' },
      outcome: 'shown',
    });
  });

  it('says how long an unanswered approval waited', async () => {
    const result = await executeHostTool('desktop_notification', { title: 'Hi' }, deps({ outcome: 'timeout' }));
    expect(textOf(result)).toBe('Nobody answered the approval in Boundary within 2 minutes, so nothing was done.');
  });

  it('skips the approval when a grant exists and stores one on "always"', async () => {
    const granted = deps({ grants: ['notify:*'] });
    await executeHostTool('desktop_notification', { title: 'Hi' }, granted);
    expect(granted.requestApproval).not.toHaveBeenCalled();
    expect(granted.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'granted' }));

    const always = deps({ outcome: 'always' });
    await executeHostTool('desktop_notification', { title: 'Hi' }, always);
    expect(always.addGrant).toHaveBeenCalledWith('notify', '*');
  });

  it('does nothing on deny or timeout and tells Hermes not to retry', async () => {
    for (const outcome of ['deny', 'timeout'] as const) {
      const d = deps({ outcome });
      const result = await executeHostTool('desktop_notification', { title: 'Hi' }, d);
      expect(result.isError).toBe(true);
      expect(d.showNotification).not.toHaveBeenCalled();
      expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: outcome === 'deny' ? 'denied' : 'timeout' }));
    }
  });

  it('titles a notification "Boundary" when the model leaves the title out or blank', async () => {
    for (const args of [{ body: 'hi' }, { title: ' ', body: 'hi' }]) {
      const d = deps();
      expect((await executeHostTool('desktop_notification', args, d)).isError).toBeUndefined();
      expect(d.showNotification).toHaveBeenCalledWith('Boundary', 'hi');
    }
  });

  it('turns the macOS permission error into what to do, and passes other errors through', () => {
    const denied = notificationFailureMessage('The operation couldn’t be completed. (UNErrorDomain error 1.)', 'Electron');
    expect(denied).toMatch(/turn on Allow notifications for Electron in System Settings → Notifications/);
    expect(notificationFailureMessage('UNErrorDomain error 10', 'Boundary')).toBe('UNErrorDomain error 10');
  });

  it('rejects bad arguments before asking, and says so when the system does not confirm', async () => {
    for (const args of [{ title: 5 }, { title: 'x'.repeat(121) }, { title: 'x', body: 5 }, { title: 'x', extra: 1 }]) {
      const d = deps();
      expect((await executeHostTool('desktop_notification', args, d)).isError).toBe(true);
      expect(d.requestApproval).not.toHaveBeenCalled();
    }
    const d = deps({ showNotification: vi.fn(async () => 'unconfirmed' as const) });
    expect(textOf(await executeHostTool('desktop_notification', { title: 'Hi' }, d))).toMatch(/didn't confirm/);
  });
});

describe('open_url', () => {
  it('opens an http(s) link after approval, with "always" scoped to the site', async () => {
    const d = deps({ outcome: 'always' });
    const result = await executeHostTool('open_url', { url: 'https://Example.com/a?b=1' }, d);
    expect(textOf(result)).toMatch(/Opened https:\/\/example.com\/a\?b=1/);
    expect(d.requestApproval).toHaveBeenCalledWith(expect.objectContaining({ detail: 'https://example.com/a?b=1' }));
    expect(d.addGrant).toHaveBeenCalledWith('open_url', 'example.com');
    expect(d.openExternal).toHaveBeenCalledWith('https://example.com/a?b=1');

    const again = deps({ grants: ['open_url:example.com'] });
    await executeHostTool('open_url', { url: 'https://example.com/other' }, again);
    expect(again.requestApproval).not.toHaveBeenCalled();
    await executeHostTool('open_url', { url: 'https://another.example/' }, again);
    expect(again.requestApproval).toHaveBeenCalledTimes(1);
  });

  it('refuses other schemes and junk without asking', async () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'x-apple.systempreferences:', 'not a url', '']) {
      const d = deps();
      expect((await executeHostTool('open_url', { url }, d)).isError, url).toBe(true);
      expect(d.requestApproval).not.toHaveBeenCalled();
      expect(d.openExternal).not.toHaveBeenCalled();
    }
  });
});

describe('clipboard', () => {
  it('writes after approval and never puts the text in the audit', async () => {
    const d = deps();
    await executeHostTool('clipboard_write', { text: 'secret value' }, d);
    expect(d.writeClipboard).toHaveBeenCalledWith('secret value');
    expect(d.requestApproval).toHaveBeenCalledWith(expect.objectContaining({ detail: 'secret value' }));
    const audited = JSON.stringify((d.audit as ReturnType<typeof vi.fn>).mock.calls);
    expect(audited).not.toContain('secret value');
    expect(audited).toContain('"chars":12');
  });

  it('keeps clipboard text out of the audit even on invalid calls', async () => {
    const d = deps();
    await executeHostTool('clipboard_write', { text: 'secret value', extra: true }, d);
    expect(JSON.stringify((d.audit as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('secret value');
  });

  it('asks on every read, with no "always", and returns the text', async () => {
    const d = deps({ grants: ['clipboard_read:*'] });
    const result = await executeHostTool('clipboard_read', {}, d);
    expect(d.requestApproval).toHaveBeenCalledWith(expect.objectContaining({ alwaysDescription: undefined }));
    expect(textOf(result)).toBe('copied text');
    expect(JSON.stringify((d.audit as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('copied text');
  });

  it('reads nothing when declined', async () => {
    const d = deps({ outcome: 'deny' });
    expect((await executeHostTool('clipboard_read', {}, d)).isError).toBe(true);
    expect(d.readClipboard).not.toHaveBeenCalled();
  });
});

describe('files', () => {
  it('grants read_file for 24 hours on exactly the picked files', async () => {
    const d = deps();
    const result = await executeHostTool('pick_files', { purpose: 'the sales numbers', extensions: ['.CSV', 'bad ext!'] }, d);
    expect(d.pickFiles).toHaveBeenCalledWith({ message: 'Hermes asks: the sales numbers', multiple: false, extensions: ['csv'] });
    expect(d.addGrant).toHaveBeenCalledWith('read_file', '/Users/me/data/report.csv', new Date(NOW + 86_400_000).toISOString());
    const body = JSON.parse(textOf(result));
    expect(body.files[0]).toEqual({ path: '/Users/me/data/report.csv', name: 'report.csv', bytes: 12 });
    expect(body.how_to_read).toMatch(/not in your filesystem.*read_file/s);
  });

  it('names the built-in agent by its current name in the prompt and the approval card', async () => {
    const d = deps({ agentName: () => 'Iris' });
    await executeHostTool('pick_files', { purpose: 'the sales numbers' }, d);
    expect(d.pickFiles).toHaveBeenCalledWith(expect.objectContaining({ message: 'Iris asks: the sales numbers' }));
    await executeHostTool('desktop_notification', { title: 'Hi' }, d);
    expect(d.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ alwaysDescription: 'From now on, Iris can show desktop notifications without asking.' })
    );
  });

  it('reads a picked text file and refuses anything not picked', async () => {
    const d = deps({ grants: ['read_file:/Users/me/data/report.csv'] });
    expect(textOf(await executeHostTool('read_file', { path: '/Users/me/data/report.csv' }, d))).toBe('a,b\n1,2\n');
    expect(JSON.stringify((d.audit as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('1,2');

    for (const filePath of ['/Users/me/.ssh/id_rsa', '/Users/me/data/../data/../.ssh/id_rsa', 'report.csv']) {
      const result = await executeHostTool('read_file', { path: filePath }, d);
      expect(result.isError, filePath).toBe(true);
    }
    expect(d.readFile).toHaveBeenCalledTimes(1);
  });

  it('refuses big and binary files', async () => {
    const big = deps({ grants: ['read_file:/f'], fileSize: vi.fn(async () => 2 * 1024 * 1024) });
    expect(textOf(await executeHostTool('read_file', { path: '/f' }, big))).toMatch(/up to/);
    const binary = deps({ grants: ['read_file:/f'], readFile: vi.fn(async () => Buffer.from([0x50, 0, 0x4b])) });
    expect(textOf(await executeHostTool('read_file', { path: '/f' }, binary))).toMatch(/not text/);
  });

  it('saves through the Save dialog every time and never audits contents', async () => {
    const d = deps();
    const result = await executeHostTool('write_file', { suggested_name: '../../etc/notes.md', content: 'private draft' }, d);
    expect(d.chooseSavePath).toHaveBeenCalledWith({ defaultName: 'notes.md' });
    expect(d.writeFile).toHaveBeenCalledWith('/Users/me/Downloads/notes.md', 'private draft');
    expect(textOf(result)).toMatch(/Saved to/);
    expect(JSON.stringify((d.audit as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('private draft');

    const cancelled = deps({ chooseSavePath: vi.fn(async () => null) });
    expect(textOf(await executeHostTool('write_file', { suggested_name: 'a.txt', content: 'x' }, cancelled))).toMatch(/cancelled.*Do not retry it/);
    expect(cancelled.writeFile).not.toHaveBeenCalled();
  });

  describe('write_file with the change ledger', () => {
    const kept = [{ path: '/real/notes.md', op: 'modify', existed: true, stored: '/r/0', method: 'clone', mode: 0o644, bytes: 3, isDir: false }];
    function ledgerDeps(over: { keep?: unknown; claim?: unknown; available?: boolean } = {}) {
      const changes = {
        available: vi.fn(() => over.available ?? true),
        claim: vi.fn(() => ('claim' in over ? over.claim : { sessionId: 's1', turnKey: 't1' })),
        restore: { keep: vi.fn(async () => ('keep' in over ? over.keep : { ok: true, kept, copiedBytes: 0 })) },
        begin: vi.fn(async () => undefined),
        finish: vi.fn(async (id: string) => ({ id })),
        discard: vi.fn(async () => undefined),
        resolvePath: vi.fn(async () => '/real/notes.md'),
        newId: () => 'id1',
      };
      return { changes: changes as unknown as HostToolDeps['changes'], raw: changes };
    }

    it('keeps the original before writing and records the entry under the claimed turn', async () => {
      const { changes, raw } = ledgerDeps();
      const d = deps({ changes });
      await executeHostTool('write_file', { suggested_name: 'notes.md', content: 'new' }, d);
      expect(raw.restore.keep).toHaveBeenCalledWith('id1', [{ path: '/real/notes.md', op: 'modify' }]);
      expect(raw.claim).toHaveBeenCalledWith({ command: 'write_file notes.md', cwd: '/Users/me' }, NOW);
      expect(raw.restore.keep.mock.invocationCallOrder[0]).toBeLessThan((d.writeFile as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]);
      expect(raw.begin.mock.invocationCallOrder[0]).toBeLessThan((d.writeFile as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]);
      expect(raw.finish).toHaveBeenCalledWith('id1', undefined);
      expect(raw.begin).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'id1', tool: 'write_file', sessionId: 's1', turnKey: 't1', kept, command: '/Users/me/Downloads/notes.md' })
      );
    });

    it('claims the turn before the Save dialog, so a slow dialog keeps the attribution', async () => {
      let clock = NOW;
      const { changes, raw } = ledgerDeps();
      raw.claim.mockImplementation(((_args: unknown, at: number) =>
        at === NOW ? { sessionId: 's1', turnKey: 't1' } : null) as never);
      const d = deps({
        changes,
        now: () => clock,
        chooseSavePath: vi.fn(async () => {
          clock += 30_000;
          return '/Users/me/Downloads/notes.md';
        }),
      });
      await executeHostTool('write_file', { suggested_name: 'notes.md', content: 'new' }, d);
      expect(raw.claim).toHaveBeenCalledTimes(1);
      expect(raw.claim.mock.invocationCallOrder[0]).toBeLessThan((d.chooseSavePath as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]);
      expect(raw.begin).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', turnKey: 't1' }));
    });

    it('records no chat when the call has no claim, and creates when the file is new', async () => {
      const { changes, raw } = ledgerDeps({ claim: null });
      const d = deps({ changes, fileSize: vi.fn(async () => null) });
      await executeHostTool('write_file', { suggested_name: 'notes.md', content: 'new' }, d);
      expect(raw.restore.keep).toHaveBeenCalledWith('id1', [{ path: '/real/notes.md', op: 'create' }]);
      expect(raw.begin).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null, turnKey: null }));
    });

    it('records nothing while host access is unavailable (flag off, not macOS, or level Off)', async () => {
      const { changes, raw } = ledgerDeps({ available: false });
      const d = deps({ changes });
      const result = await executeHostTool('write_file', { suggested_name: 'notes.md', content: 'new' }, d);
      expect(textOf(result)).toBe('Saved to /Users/me/Downloads/notes.md.');
      expect(d.writeFile).toHaveBeenCalled();
      expect(raw.claim).not.toHaveBeenCalled();
      expect(raw.restore.keep).not.toHaveBeenCalled();
      expect(raw.begin).not.toHaveBeenCalled();
      expect(raw.finish).not.toHaveBeenCalled();
    });

    it('still saves, with no entry, when the original can not be kept', async () => {
      const { changes, raw } = ledgerDeps({ keep: { ok: false, reason: 'original-unreadable' } });
      const d = deps({ changes });
      const result = await executeHostTool('write_file', { suggested_name: 'notes.md', content: 'new' }, d);
      expect(textOf(result)).toMatch(/Saved to/);
      expect(raw.begin).not.toHaveBeenCalled();
    });

    it('discards the entry and its original when the write fails', async () => {
      const { changes, raw } = ledgerDeps();
      const d = deps({ changes, writeFile: vi.fn(async () => { throw new Error('disk full'); }) });
      const result = await executeHostTool('write_file', { suggested_name: 'notes.md', content: 'new' }, d);
      expect(result.isError).toBe(true);
      expect(raw.discard).toHaveBeenCalledWith('id1');
      expect(raw.finish).not.toHaveBeenCalled();
    });
  });

  it('reports a cancelled picker without granting anything', async () => {
    const d = deps({ pickFiles: vi.fn(async () => []) });
    expect(textOf(await executeHostTool('pick_files', { purpose: 'x' }, d))).toMatch(/didn't choose/);
    expect(d.addGrant).not.toHaveBeenCalled();
  });
});

it('refuses unknown tools', async () => {
  const d = deps();
  const result = await executeHostTool('run_shell', { cmd: 'ls' }, d);
  expect(result.isError).toBe(true);
  expect(d.requestApproval).not.toHaveBeenCalled();
});

describe('propose_plan', () => {
  const plan = { title: 'Newsletter', steps: [{ title: 'Read notes', detail: 'Six files' }, { title: 'Draft', detail: '' }] };

  it('tells the agent to wait, and audits only the step count', async () => {
    const d = deps();
    const result = await executeHostTool('propose_plan', plan, d);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('stop and wait');
    expect(d.requestApproval).not.toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith({ tool: 'propose_plan', decision: 'allowed', args: { steps: 2 }, outcome: 'shown' });
  });

  it('refuses a call while step plans are off', async () => {
    const d = deps({ stepPlansOn: () => false });
    expect((await executeHostTool('propose_plan', plan, d)).isError).toBe(true);
    expect(d.audit).toHaveBeenCalledWith({ tool: 'propose_plan', decision: 'denied', args: {}, outcome: 'switched off' });
  });

  it.each([
    [{ title: 'Secret job', steps: [] }, '1 to 30'],
    [{ title: 'T', steps: [{ title: 'a', 'Secret job': 'x' }] }, 'Unexpected'],
    [{ title: 'T', 'Secret job': 'x' }, 'Unexpected'],
  ])('refuses %j without auditing its text', async (args, message) => {
    const d = deps();
    const result = await executeHostTool('propose_plan', args, d);
    expect(result.content[0].text).toContain(message);
    expect(JSON.stringify(vi.mocked(d.audit).mock.calls)).not.toContain('Secret job');
  });
});

describe('finish_step', () => {
  const report = { run_id: 'k3j9x2ab', step_id: 's2', summary: 'Secret summary', outcome: 'blocked', question: 'Secret question' };

  it('records the report, tells the agent to stop, and audits only the outcome', async () => {
    const d = deps();
    const result = await executeHostTool('finish_step', report, d);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('end your turn');
    expect(d.reportStep).toHaveBeenCalledWith({
      runId: 'k3j9x2ab',
      stepId: 's2',
      summary: 'Secret summary',
      outcome: 'blocked',
      question: 'Secret question',
    });
    expect(d.requestApproval).not.toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith({ tool: 'finish_step', decision: 'allowed', args: { outcome: 'blocked' }, outcome: 'recorded' });
    expect(JSON.stringify(vi.mocked(d.audit).mock.calls)).not.toContain('Secret');
  });

  it('returns why a report was refused as an error', async () => {
    const d = deps({ reportStep: vi.fn(() => ({ ok: false as const, message: 'No plan step is running.' })) });
    const result = await executeHostTool('finish_step', report, d);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('No plan step is running.');
    expect(d.audit).toHaveBeenCalledWith({ tool: 'finish_step', decision: 'invalid', args: { outcome: 'blocked' }, outcome: 'refused' });
    expect(JSON.stringify(vi.mocked(d.audit).mock.calls)).not.toContain('Secret');
  });

  it('takes the running step’s report after step plans are switched off', async () => {
    const d = deps({ stepPlansOn: () => false });
    expect((await executeHostTool('finish_step', report, d)).isError).toBeUndefined();
    expect(d.reportStep).toHaveBeenCalledTimes(1);
  });

  it('refuses a call while step plans are off and no such step is running', async () => {
    const d = deps({ stepPlansOn: () => false, reportStep: vi.fn(() => ({ ok: false as const, message: 'No plan step is running.' })) });
    const result = await executeHostTool('finish_step', report, d);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('switched off');
    expect(d.audit).toHaveBeenCalledWith({ tool: 'finish_step', decision: 'denied', args: {}, outcome: 'switched off' });
  });

  it('refuses an unreadable report without auditing its text', async () => {
    const d = deps();
    const result = await executeHostTool('finish_step', { ...report, 'Secret key': 'x' }, d);
    expect(textOf(result)).toContain('Unexpected');
    expect(d.reportStep).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(d.audit).mock.calls)).not.toContain('Secret');
  });
});

describe('offer_setup', () => {
  it('asks nothing and tells the model the card is showing', async () => {
    const d = deps();
    const result = await executeHostTool('offer_setup', { kind: 'calendar' }, d);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('Connect a calendar card');
    expect(d.requestApproval).not.toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith({ tool: 'offer_setup', decision: 'allowed', args: { kind: 'calendar' }, outcome: 'offered' });
  });

  it('refuses once a calendar is connected and points to the access settings', async () => {
    const d = deps({ calendarConnected: vi.fn(() => true) });
    const result = await executeHostTool('offer_setup', { kind: 'calendar' }, d);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Services → Calendar');
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'invalid', outcome: 'already connected' }));
  });

  it('refuses other kinds and extra arguments', async () => {
    for (const args of [{ kind: 'email' }, {}, { kind: 'calendar', url: 'x' }]) {
      const result = await executeHostTool('offer_setup', args, deps());
      expect(result.isError).toBe(true);
    }
  });
});

describe('get_app_status', () => {
  it('returns the status with no approval, and audits the read', async () => {
    const d = deps();
    const result = await executeHostTool('get_app_status', {}, d);
    expect(JSON.parse(textOf(result))).toEqual({ version: '1.2.3', screen: { view: 'chat', sheet: null } });
    expect(d.requestApproval).not.toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith({ tool: 'get_app_status', decision: 'allowed', args: {}, outcome: 'read' });
  });

  it('refuses with the reason and reads nothing when the check fails', async () => {
    const d = deps();
    vi.mocked(d.agentApp.check).mockResolvedValue({ ok: false, reason: 'Refused because gpt is a cloud model.' });
    const result = await executeHostTool('get_app_status', {}, d);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Refused because gpt is a cloud model.');
    expect(d.agentApp.status).not.toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith({
      tool: 'get_app_status',
      decision: 'denied',
      args: {},
      outcome: 'Refused because gpt is a cloud model.',
    });
  });

  it('turns down arguments', async () => {
    const d = deps();
    expect((await executeHostTool('get_app_status', { path: '/etc' }, d)).isError).toBe(true);
    expect(d.agentApp.check).not.toHaveBeenCalled();
  });
});

describe('get_recent_problems', () => {
  it('asks first, then returns the problems', async () => {
    const d = deps();
    const result = await executeHostTool('get_recent_problems', {}, d);
    expect(d.requestApproval).toHaveBeenCalledWith(expect.objectContaining({ capability: 'app_diagnostics' }));
    expect(JSON.parse(textOf(result))).toEqual([{ ts: 't', area: 'startup', message: 'load failed' }]);
  });

  it('skips the question once always allowed', async () => {
    const d = deps({ grants: ['app_diagnostics:*'] });
    await executeHostTool('get_recent_problems', {}, d);
    expect(d.requestApproval).not.toHaveBeenCalled();
    expect(d.agentApp.problems).toHaveBeenCalled();
  });

  it('reads nothing when the user declines', async () => {
    const d = deps({ outcome: 'deny' });
    expect((await executeHostTool('get_recent_problems', {}, d)).isError).toBe(true);
    expect(d.agentApp.problems).not.toHaveBeenCalled();
  });

  it('never asks the user when the check fails', async () => {
    const d = deps();
    vi.mocked(d.agentApp.check).mockResolvedValue({ ok: false, reason: 'No model route is applied.' });
    await executeHostTool('get_recent_problems', {}, d);
    expect(d.requestApproval).not.toHaveBeenCalled();
    expect(d.agentApp.problems).not.toHaveBeenCalled();
  });
});

describe('report_signup_step', () => {
  const RUN = 'abcdef0123456789abcdef0123456789';
  const good = { run: RUN, step: 'account_form', status: 'waiting', reason: 'Needs an email address', next: 'Tell me which address to use' };

  it('records the report with the time and says so', async () => {
    const d = deps();
    const result = await executeHostTool('report_signup_step', good, d);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toMatch(/^Recorded\. .* shows this step on the provider's card\.$/);
    expect(d.recordSignupReport).toHaveBeenCalledWith(RUN, {
      step: 'account_form',
      status: 'waiting',
      reason: 'Needs an email address',
      next: 'Tell me which address to use',
      at: new Date(NOW).toISOString(),
    });
    expect(d.requestApproval).not.toHaveBeenCalled();
  });

  it('records the report whatever the sign-up flag says', async () => {
    const saved = process.env.BOUNDARY_PROVIDER_SIGNUP;
    try {
      for (const value of ['0', '1']) {
        process.env.BOUNDARY_PROVIDER_SIGNUP = value;
        const d = deps();
        const result = await executeHostTool('report_signup_step', good, d);
        expect(result.isError).toBeUndefined();
        expect(d.recordSignupReport).toHaveBeenCalledTimes(1);
      }
    } finally {
      if (saved === undefined) delete process.env.BOUNDARY_PROVIDER_SIGNUP;
      else process.env.BOUNDARY_PROVIDER_SIGNUP = saved;
    }
  });

  it('audits the run cut to 8 characters, the step and the status, and not reason or next', async () => {
    const d = deps();
    await executeHostTool('report_signup_step', good, d);
    expect(d.audit).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'report_signup_step', decision: 'allowed', args: { run: RUN.slice(0, 8), step: 'account_form', status: 'waiting' } })
    );
    const logged = JSON.stringify((d.audit as ReturnType<typeof vi.fn>).mock.calls);
    expect(logged).not.toContain('Needs an email');
    expect(logged).not.toContain(RUN);
  });

  it('refuses an unknown run and says nothing was recorded', async () => {
    const d = deps({ recordSignupReport: vi.fn(() => 'unknown' as const) });
    const result = await executeHostTool('report_signup_step', good, d);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/has no sign-up run with that id, so nothing was recorded\. Don't call this tool outside a sign-up/);
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'invalid', outcome: 'unknown run' }));
  });

  it('refuses a report after the key was connected', async () => {
    const d = deps({ recordSignupReport: vi.fn(() => 'connected' as const) });
    const result = await executeHostTool('report_signup_step', { run: RUN, step: 'key_handed_over', status: 'working' }, d);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/has already connected this sign-up's key, so nothing was recorded\.$/);
  });

  it.each([
    ['stopped without next', { ...good, status: 'stopped', next: undefined }],
    ['waiting without reason', { ...good, reason: undefined }],
    ['a reason of 301 characters', { ...good, reason: 'x'.repeat(301) }],
    ['a next of 301 characters', { ...good, next: 'x'.repeat(301) }],
    ['an unknown step', { ...good, step: 'pay' }],
    ['an unknown status', { ...good, status: 'done' }],
    ['an extra argument', { ...good, url: 'https://example.com' }],
    ['a missing run', { ...good, run: undefined }],
    ['a run over 64 characters', { ...good, run: 'a'.repeat(65) }],
  ])('refuses %s as invalid and records nothing', async (_name, args) => {
    const d = deps();
    const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    const result = await executeHostTool('report_signup_step', clean, d);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Invalid arguments: /);
    expect(d.recordSignupReport).not.toHaveBeenCalled();
  });

  it('names the missing fields when stopped or waiting lacks them', async () => {
    const result = await executeHostTool('report_signup_step', { run: RUN, step: 'verification', status: 'stopped' }, deps());
    expect(textOf(result)).toBe('Invalid arguments: reason and next are required when status is waiting or stopped');
  });

  it('accepts a working report without reason or next', async () => {
    const d = deps();
    const result = await executeHostTool('report_signup_step', { run: RUN, step: 'signed_in', status: 'working' }, d);
    expect(result.isError).toBeUndefined();
    expect(d.recordSignupReport).toHaveBeenCalledWith(RUN, { step: 'signed_in', status: 'working', at: new Date(NOW).toISOString() });
  });
});

describe('host_run', () => {
  const result = (over: Partial<HostRunResult> = {}): HostRunResult => ({
    exitCode: 0,
    stdout: '',
    stderr: '',
    truncated: false,
    timedOut: false,
    helper: null,
    durationMs: 1,
    ...over,
  });

  it('runs in the home folder without asking and audits the command, not the output', async () => {
    const d = deps();
    const reply = await executeHostTool('host_run', { command: '  df -h ' }, d);
    expect(d.requestApproval).not.toHaveBeenCalled();
    expect(d.hostRun.run).toHaveBeenCalledWith({ command: 'df -h', cwd: '/Users/me', timeoutMs: 60_000 }, ['/deny']);
    expect(textOf(reply)).toBe('exit 0\n--- stdout ---\nout\n');
    expect(reply.isError).toBeUndefined();
    expect(d.audit).toHaveBeenCalledWith({
      tool: 'host_run',
      decision: 'allowed',
      class: 'read',
      args: { command: 'df -h', cwd: '/Users/me' },
      outcome: 'exit 0, 4 chars, 12 ms',
    });
  });

  it('passes cwd and timeout through', async () => {
    const d = deps();
    await executeHostTool('host_run', { command: 'ls', cwd: '/Volumes/home', timeout_s: 5 }, d);
    expect(d.hostRun.run).toHaveBeenCalledWith({ command: 'ls', cwd: '/Volumes/home', timeoutMs: 5000 }, ['/deny']);
  });

  it.each([
    [{}, /command is required/],
    [{ command: 'ls', cwd: 'relative' }, /cwd must be an absolute path/],
    [{ command: 'ls', timeout_s: 0 }, /timeout_s/],
    [{ command: 'ls', timeout_s: 301 }, /timeout_s/],
    [{ command: 'ls', timeout_s: 1.5 }, /timeout_s/],
    [{ command: 'ls', shell: 'zsh' }, /Unexpected arguments: shell/],
  ])('refuses %j', async (args, message) => {
    const d = deps();
    const reply = await executeHostTool('host_run', args, d);
    expect(reply.isError).toBe(true);
    expect(textOf(reply)).toMatch(message);
    expect(d.hostRun.run).not.toHaveBeenCalled();
  });

  it('refuses a cwd that is not a folder', async () => {
    const d = deps();
    d.hostRun.isFolder = vi.fn(async () => false);
    const reply = await executeHostTool('host_run', { command: 'ls', cwd: '/nope' }, d);
    expect(textOf(reply)).toMatch(/not a folder/);
    expect(d.hostRun.run).not.toHaveBeenCalled();
  });

  it('says why when it is turned off, and runs nothing', async () => {
    const d = deps();
    d.hostRun.refusal = vi.fn(() => 'Commands on this computer are turned off.');
    const reply = await executeHostTool('host_run', { command: 'ls' }, d);
    expect(reply).toEqual({ content: [{ type: 'text', text: 'Commands on this computer are turned off.' }], isError: true });
    expect(d.hostRun.run).not.toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ tool: 'host_run', decision: 'denied' }));
  });

  it('marks a failing command as an error and keeps both streams', async () => {
    const d = deps();
    d.hostRun.run = vi.fn(async () => result({ exitCode: 2, stdout: 'a\n', stderr: 'b\n' }));
    const reply = await executeHostTool('host_run', { command: 'x' }, d);
    expect(reply.isError).toBe(true);
    expect(textOf(reply)).toBe('exit 2\n--- stdout ---\na\n\n--- stderr ---\nb\n');
  });

  it('reports a run that could not start as an error', async () => {
    const d = deps();
    d.hostRun.run = vi.fn(async () => {
      throw new Error('spawn sandbox-exec ENOENT');
    });
    const reply = await executeHostTool('host_run', { command: 'x' }, d);
    expect(textOf(reply)).toMatch(/could not run the command: spawn sandbox-exec ENOENT/);
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ tool: 'host_run', decision: 'error' }));
  });

  it('tells the agent to hand changes to the user when the sandbox blocked something', () => {
    expect(hostRunResultText(result({ exitCode: 1, stderr: 'touch: x: Operation not permitted\n' }), 60)).toMatch(
      /name each file explicitly, or give the user the command/
    );
    expect(hostRunResultText(result({ exitCode: 1, stderr: 'no such file\n' }), 60)).not.toMatch(/exact command/);
  });

  it('reads "Permission denied" as a sandbox block on Linux only', () => {
    const blocked = result({ exitCode: 1, stderr: 'bash: /home/me/x: Permission denied\n' });
    expect(hostRunResultText(blocked, 60, null, 'linux')).toMatch(/name each file explicitly/);
    expect(hostRunResultText(blocked, 60, null, 'darwin')).not.toMatch(/name each file explicitly/);
  });

  it('names a timeout and the output limit', () => {
    expect(hostRunResultText(result({ exitCode: null, timedOut: true }), 30)).toMatch(/^stopped after 30 s \(timeout\)/);
    expect(hostRunResultText(result({ exitCode: null, truncated: true, stdout: 'abc' }), 30)).toMatch(/^stopped after 3 characters/);
  });

  describe('changes and lasting changes', () => {
    const writes = [{ path: '/Users/me/a.txt', op: 'modify' as const }];
    const kept = [{ path: '/Users/me/a.txt', op: 'modify', existed: true, stored: '/r/0', method: 'clone', mode: 0o644, bytes: 3, isDir: false }];
    const changeDeps = () => {
      const d = deps();
      d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'change', writes }));
      d.changes.restore.keep = vi.fn(async () => ({ ok: true as const, kept: kept as never, copiedBytes: 0 }));
      d.changes.claim = vi.fn(() => ({ sessionId: 's1', turnKey: 't1' }));
      return d;
    };
    const order = (fn: unknown) => (fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];

    it('keeps originals, begins the entry, runs under the allow, finishes, and audits the change', async () => {
      const d = changeDeps();
      const reply = await executeHostTool('host_run', { command: 'echo x > a.txt' }, d);
      expect(textOf(reply)).toBe('exit 0\nKept originals: 1 file. The user can undo this change.\n--- stdout ---\nout\n');
      expect(d.hostRun.predict).toHaveBeenCalledWith('echo x > a.txt', '/Users/me', ['/deny']);
      expect(d.changes.restore.keep).toHaveBeenCalledWith('id1', writes);
      expect(d.changes.claim).toHaveBeenCalledWith({ command: 'echo x > a.txt', cwd: '/Users/me' }, NOW);
      expect(d.changes.begin).toHaveBeenCalledWith({
        id: 'id1',
        at: new Date(NOW).toISOString(),
        command: 'echo x > a.txt',
        cwd: '/Users/me',
        tool: 'host_run',
        sessionId: 's1',
        turnKey: 't1',
        kept,
      });
      expect(d.hostRun.run).toHaveBeenCalledWith({
        command: 'echo x > a.txt',
        cwd: '/Users/me',
        timeoutMs: 60_000,
        writes,
      }, ['/deny']);
      const keepAt = order(d.changes.restore.keep);
      expect(keepAt).toBeLessThan(order(d.changes.begin));
      expect(order(d.changes.begin)).toBeLessThan(order(d.hostRun.run));
      expect(order(d.hostRun.run)).toBeLessThan(order(d.changes.finish));
      expect(d.changes.finish).toHaveBeenCalledWith('id1', undefined);
      expect(d.changes.claim).toHaveBeenCalledTimes(1);
      expect(d.changes.discard).not.toHaveBeenCalled();
      expect(d.audit).toHaveBeenCalledWith({
        tool: 'host_run',
        decision: 'allowed',
        class: 'change',
        entryId: 'id1',
        paths: ['/Users/me/a.txt'],
        pathCount: 1,
        args: { command: 'echo x > a.txt', cwd: '/Users/me' },
        outcome: 'exit 0, 4 chars, 12 ms',
      });
    });

    it('records no chat when the call has no claim, before or after the run', async () => {
      const d = changeDeps();
      d.changes.claim = vi.fn(() => null);
      await executeHostTool('host_run', { command: 'echo x > a.txt' }, d);
      expect(d.changes.begin).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null, turnKey: null }));
      expect(d.changes.claim).toHaveBeenCalledTimes(2);
      expect(d.changes.finish).toHaveBeenCalledWith('id1', undefined);
    });

    it('claims once more at finish when the tool.start arrived after the call began', async () => {
      const d = changeDeps();
      d.changes.claim = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce({ sessionId: 's1', turnKey: 't1' });
      await executeHostTool('host_run', { command: 'echo x > a.txt' }, d);
      expect(d.changes.begin).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null, turnKey: null }));
      expect(d.changes.finish).toHaveBeenCalledWith('id1', { sessionId: 's1', turnKey: 't1' });
    });

    it('still finishes the entry when the command exits non-zero', async () => {
      const d = changeDeps();
      d.hostRun.run = vi.fn(async () => result({ exitCode: 1, stderr: 'boom\n' }));
      const reply = await executeHostTool('host_run', { command: 'echo x > a.txt; false' }, d);
      expect(reply.isError).toBe(true);
      expect(d.changes.finish).toHaveBeenCalledWith('id1', undefined);
      expect(d.changes.discard).not.toHaveBeenCalled();
    });

    it('discards the entry when the runner throws before spawning', async () => {
      const d = changeDeps();
      d.hostRun.run = vi.fn(async () => {
        throw new Error('spawn sandbox-exec ENOENT');
      });
      const reply = await executeHostTool('host_run', { command: 'echo x > a.txt' }, d);
      expect(reply.isError).toBe(true);
      expect(d.changes.discard).toHaveBeenCalledWith('id1');
      expect(d.changes.finish).not.toHaveBeenCalled();
    });

    it('refuses on Linux a write the sandbox cannot limit, with the write-through hint, before keeping anything', async () => {
      const d = changeDeps();
      d.hostRun.unlimitableWrite = vi.fn(async () => '/Users/me/a.txt');
      const reply = await executeHostTool('host_run', { command: 'rm a.txt' }, d);
      expect(reply.isError).toBe(true);
      expect(textOf(reply)).toContain("(it deletes or renames in a folder, which the Linux sandbox can't limit to the files named)");
      expect(textOf(reply)).toContain('cat "$TMPDIR/f" > f');
      expect(textOf(reply)).toMatch(/Otherwise give the user the exact command and say what it will do\.$/);
      expect(d.hostRun.unlimitableWrite).toHaveBeenCalledWith(writes, ['/deny']);
      expect(d.changes.restore.keep).not.toHaveBeenCalled();
      expect(d.hostRun.run).not.toHaveBeenCalled();
      expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ tool: 'host_run', decision: 'denied', class: 'lasting' }));
    });

    it('works out the deny list once and gives the same one to the predictor, the Linux planner and the run', async () => {
      const d = changeDeps();
      const list = ['/Users/me/Library/Safari'];
      d.hostRun.denyPaths = vi.fn(() => list);
      d.hostRun.unlimitableWrite = vi.fn(async () => null);
      await executeHostTool('host_run', { command: 'echo x > a.txt' }, d);
      expect(d.hostRun.denyPaths).toHaveBeenCalledTimes(1);
      expect((d.hostRun.predict as ReturnType<typeof vi.fn>).mock.calls[0][2]).toBe(list);
      expect((d.hostRun.unlimitableWrite as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe(list);
      expect((d.hostRun.run as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe(list);
    });

    it('runs a change on Linux when every write can be limited', async () => {
      const d = changeDeps();
      d.hostRun.unlimitableWrite = vi.fn(async () => null);
      await executeHostTool('host_run', { command: 'echo x > a.txt' }, d);
      expect(d.hostRun.run).toHaveBeenCalledWith(expect.objectContaining({ writes }), ['/deny']);
    });

    it('still refuses a denied path without a card', async () => {
      const d = deps();
      d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'lasting', reason: 'denied-path' }));
      const reply = await executeHostTool('host_run', { command: 'x' }, d);
      expect(reply.isError).toBe(true);
      expect(textOf(reply)).toContain("(a path the agent can't reach), so ");
      expect(d.requestApproval).not.toHaveBeenCalled();
      expect(d.hostRun.run).not.toHaveBeenCalled();
      expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ tool: 'host_run', decision: 'denied', class: 'lasting' }));
    });

    describe('consequence cards', () => {
      const shareWrites = [{ path: '/Volumes/home/a.docx', op: 'delete' as const }];
      const shareChange = [{ path: '/Volumes/home/a.docx', op: 'modify' as const }];
      const networkDeps = (w: typeof shareWrites | typeof shareChange = shareWrites, over: Parameters<typeof deps>[0] = {}) => {
        const d = deps(over);
        d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'change', writes: w }));
        d.changes.restore.keep = vi.fn(async () => ({ ok: false as const, reason: 'network-volume' as const }));
        return d;
      };
      const request = (d: HostToolDeps) => (d.requestApproval as ReturnType<typeof vi.fn>).mock.calls[0][0];

      it('network delete asks with the card and runs with predicted writes on allow', async () => {
        const d = networkDeps();
        const reply = await executeHostTool('host_run', { command: 'rm /Volumes/home/a.docx' }, d);
        expect(request(d)).toMatchObject({
          capability: 'host_lasting',
          title: 'Delete 1 file on "home"',
          detail: 'rm /Volumes/home/a.docx',
          alwaysDescription: 'Don\'t ask again for deletes on "home"',
          consequence: { loss: "Network shares have no Trash. These files can't be recovered after this.", more: 0 },
        });
        expect(d.hostRun.run).toHaveBeenCalledWith({ command: 'rm /Volumes/home/a.docx', cwd: '/Users/me', timeoutMs: 60_000, writes: shareWrites }, ['/deny']);
        expect(d.changes.restore.keep).toHaveBeenCalledTimes(1);
        expect(d.changes.begin).not.toHaveBeenCalled();
        expect(textOf(reply)).toBe('exit 0\n--- stdout ---\nout\n');
        expect(d.audit).toHaveBeenCalledWith(
          expect.objectContaining({ tool: 'host_run', decision: 'allowed', class: 'lasting', paths: ['/Volumes/home/a.docx'], pathCount: 1 })
        );
      });

      it('the card expires early enough for the run to finish inside the bridge call', async () => {
        const d = networkDeps();
        await executeHostTool('host_run', { command: 'rm /Volumes/home/a.docx' }, d);
        // 145 s budget under the bridge's 150 s, less the 60 s run.
        expect((d.requestApproval as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe(85_000);
      });

      it('a long run still gets a card of at least 30 s, and the run gets what is left of the call', async () => {
        let clock = NOW;
        const d = networkDeps();
        d.now = () => clock;
        d.requestApproval = vi.fn(async () => {
          clock += 40_000;
          return 'allow' as const;
        });
        await executeHostTool('host_run', { command: 'rm /Volumes/home/a.docx', timeout_s: 300 }, d);
        expect((d.requestApproval as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe(30_000);
        expect(d.hostRun.run).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 105_000 }), ['/deny']);
      });

      it('always saves the grant and the next call runs without a card', async () => {
        const d = networkDeps(shareWrites, { outcome: 'always' });
        await executeHostTool('host_run', { command: 'rm /Volumes/home/a.docx' }, d);
        expect(d.addGrant).toHaveBeenCalledWith('host_lasting', 'network-delete:/Volumes/home');
        await executeHostTool('host_run', { command: 'rm /Volumes/home/a.docx' }, d);
        expect(d.requestApproval).toHaveBeenCalledTimes(1);
        expect(d.hostRun.run).toHaveBeenCalledTimes(2);
        expect(d.audit).toHaveBeenLastCalledWith(expect.objectContaining({ decision: 'granted', class: 'lasting' }));
      });

      it('a delete grant covers a change on the same volume', async () => {
        const d = networkDeps(shareChange, { grants: ['host_lasting:network-delete:/Volumes/home'] });
        await executeHostTool('host_run', { command: 'echo x > /Volumes/home/a.docx' }, d);
        expect(d.requestApproval).not.toHaveBeenCalled();
        expect(d.hostRun.run).toHaveBeenCalled();
      });

      it('a change grant does not cover a delete', async () => {
        const d = networkDeps(shareWrites, { grants: ['host_lasting:network-change:/Volumes/home'] });
        await executeHostTool('host_run', { command: 'rm /Volumes/home/a.docx' }, d);
        expect(d.requestApproval).toHaveBeenCalledTimes(1);
      });

      it("a start-up write asks even with every grant saved, and offers no Don't ask again", async () => {
        const d = deps({
          grants: ['host_lasting:network-delete:/Volumes/home', 'host_lasting:network-change:/Volumes/home', 'host_lasting:too-large:/'],
        });
        const mixed = [{ path: '/Users/me/.zshrc', op: 'modify' as const }, ...shareWrites];
        d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'lasting', reason: 'startup-item', writes: mixed }));
        await executeHostTool('host_run', { command: 'echo x >> ~/.zshrc; rm /Volumes/home/a.docx' }, d);
        expect(request(d)).toMatchObject({ title: 'Change 2 files, including start-up files' });
        expect(request(d).alwaysDescription).toBeUndefined();
        expect(d.hostRun.run).toHaveBeenCalledWith(expect.objectContaining({ writes: mixed }), ['/deny']);
      });

      it('refuses on Linux a start-up write the sandbox cannot limit, without a card', async () => {
        const d = deps();
        const startup = [{ path: '/Users/me/.zshrc', op: 'delete' as const }];
        d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'lasting', reason: 'startup-item', writes: startup }));
        d.hostRun.unlimitableWrite = vi.fn(async () => '/Users/me/.zshrc');
        const reply = await executeHostTool('host_run', { command: 'rm ~/.zshrc' }, d);
        expect(reply.isError).toBe(true);
        expect(textOf(reply)).toContain("(it deletes or renames in a folder, which the Linux sandbox can't limit to the files named)");
        expect(d.hostRun.unlimitableWrite).toHaveBeenCalledWith(startup, ['/deny']);
        expect(d.requestApproval).not.toHaveBeenCalled();
        expect(d.hostRun.run).not.toHaveBeenCalled();
        expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ tool: 'host_run', decision: 'denied', class: 'lasting' }));
      });

      it('shows the start-up card on Linux when every write can be limited', async () => {
        const d = deps();
        const startup = [{ path: '/Users/me/.zshrc', op: 'modify' as const }];
        d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'lasting', reason: 'startup-item', writes: startup }));
        d.hostRun.unlimitableWrite = vi.fn(async () => null);
        await executeHostTool('host_run', { command: 'echo x >> ~/.zshrc' }, d);
        expect(request(d)).toMatchObject({ title: 'Edit ~/.zshrc' });
        expect(d.hostRun.run).toHaveBeenCalledWith(expect.objectContaining({ writes: startup }), ['/deny']);
      });

      it('not now returns the not-now text and runs nothing', async () => {
        const d = networkDeps(shareWrites, { outcome: 'deny' });
        const reply = await executeHostTool('host_run', { command: 'rm /Volumes/home/a.docx' }, d);
        expect(textOf(reply)).toBe('The user chose not to do this. Say what the command would have done and move on; do not retry it.');
        expect(reply.isError).toBe(true);
        expect(d.hostRun.run).not.toHaveBeenCalled();
        expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'denied', class: 'lasting' }));
      });

      it('a card nobody answers runs nothing and audits the timeout', async () => {
        const d = networkDeps(shareWrites, { outcome: 'timeout' });
        const reply = await executeHostTool('host_run', { command: 'rm /Volumes/home/a.docx' }, d);
        expect(textOf(reply)).toBe('Nobody answered the card in Boundary within 85 s, so nothing was done.');
        expect(d.hostRun.run).not.toHaveBeenCalled();
        expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'timeout', class: 'lasting' }));
      });

      it.each([
        [{ kind: 'lasting', reason: 'other-user', program: 'sudo' }, 'Run a command as another user'],
        [{ kind: 'lasting', reason: 'blocked-program', program: 'osascript' }, 'Run osascript'],
      ] as const)('hands the command back on Do it and runs nothing (%o)', async (prediction, title) => {
        const d = deps();
        d.hostRun.predict = vi.fn(async (): Promise<Prediction> => prediction);
        const reply = await executeHostTool('host_run', { command: 'sudo rm x' }, d);
        expect(request(d)).toMatchObject({ title, consequence: { handBack: true, command: 'sudo rm x' } });
        expect(textOf(reply)).toMatch(/^The user wants this done, but .+ can't run it\. Give them the exact command to run in Terminal and say what it will do\.$/);
        expect(d.hostRun.run).not.toHaveBeenCalled();
      });

      it('a command it cannot read ahead that hits a blocked write keeps the hint and gets no card', async () => {
        const d = deps();
        d.hostRun.run = vi.fn(async () => result({ exitCode: 1, stderr: 'bash: out.txt: Operation not permitted\n' }));
        const reply = await executeHostTool('host_run', { command: 'make out.txt' }, d);
        expect(d.requestApproval).not.toHaveBeenCalled();
        expect(textOf(reply)).toContain('Some of this was blocked.');
      });
    });

    it('runs an unreadable command read-only, as in phase 1, and says so in the audit', async () => {
      const d = deps();
      d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'lasting', reason: 'unreadable' }));
      const reply = await executeHostTool('host_run', { command: 'echo $HOME' }, d);
      expect(textOf(reply)).toBe('exit 0\n--- stdout ---\nout\n');
      expect(d.hostRun.run).toHaveBeenCalledWith({ command: 'echo $HOME', cwd: '/Users/me', timeoutMs: 60_000 }, ['/deny']);
      expect(d.changes.restore.keep).not.toHaveBeenCalled();
      expect(d.changes.begin).not.toHaveBeenCalled();
      expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ class: 'read', predicted: 'unreadable', decision: 'allowed' }));
    });

    it('caps the audited paths at 50 and records the count', async () => {
      const d = changeDeps();
      const many = Array.from({ length: 60 }, (_, i) => ({ path: `/Users/me/f${i}`, op: 'modify' as const }));
      d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'change', writes: many }));
      await executeHostTool('host_run', { command: 'touch f*' }, d);
      const entry = (d.audit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0];
      expect(entry.paths).toHaveLength(50);
      expect(entry.pathCount).toBe(60);
    });

    it('never keeps originals for a read', async () => {
      const d = deps();
      await executeHostTool('host_run', { command: 'ls' }, d);
      expect(d.changes.restore.keep).not.toHaveBeenCalled();
      expect(d.changes.begin).not.toHaveBeenCalled();
    });
  });
});

describe('host_run system runs', () => {
  const BUDGET = 145_000;
  const base = (over: Partial<HostRunResult> = {}): HostRunResult => ({
    exitCode: 0, stdout: 'ok\n', stderr: '', truncated: false, timedOut: false, helper: null, durationMs: 5, ...over,
  });
  const unmount: SystemRun = { action: 'diskutil-unmount', argv: ['/usr/sbin/diskutil', 'unmount', '/Volumes/x'], elevated: false };
  const sudoRun: SystemRun = { action: 'sudo', argv: ['/usr/sbin/diskutil', 'unmount', '/Volumes/x'], elevated: true };
  const dock: SystemRun = {
    action: 'defaults-write',
    argv: ['/usr/bin/defaults', 'write', 'com.apple.dock', 'autohide', '-bool', 'true'],
    elevated: false,
    defaults: { domain: 'com.apple.dock', key: 'autohide', value: 'true', wholeDomain: false },
  };
  const boot: SystemRun = {
    action: 'launchctl-bootstrap',
    argv: ['/bin/launchctl', 'bootstrap', 'gui/501', 'Library/Safari/x.plist'],
    elevated: false,
    plist: { label: 'x.job', program: ['/usr/bin/true'] },
  };
  const withSystem = (run: SystemRun | null, over: Partial<HostToolDeps> & { outcome?: ApprovalOutcome; grants?: string[] } = {}) => {
    const d = deps(over);
    d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'lasting', reason: 'blocked-program', program: 'x' }));
    d.hostRun.classifySystem = vi.fn(async () => run);
    return d;
  };
  const ran = (over: Partial<SystemRunResult> = {}): SystemRunResult => ({ ...base(), auth: 'ran', elevated: false, ...over });
  const card = (d: HostToolDeps) => (d.requestApproval as ReturnType<typeof vi.fn>).mock.calls[0][0];

  it('asks with the system-run card and runs argv on Do it', async () => {
    const d = withSystem(unmount);
    const reply = await executeHostTool('host_run', { command: 'diskutil unmount /Volumes/x' }, d);
    expect(card(d)).toMatchObject({ title: expect.any(String), consequence: { command: 'diskutil unmount /Volumes/x' } });
    expect(d.hostRun.runSystem).toHaveBeenCalledWith(expect.objectContaining({ run: unmount, cwd: '/Users/me' }));
    expect(d.hostRun.run).not.toHaveBeenCalled();
    expect(textOf(reply)).toContain('ok');
    expect(d.audit).toHaveBeenCalledWith(
      expect.objectContaining({ class: 'lasting', runner: 'system', decision: 'allowed', outcome: 'exit 0, 3 chars, 5 ms' })
    );
    expect((d.audit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]).not.toHaveProperty('elevated');
  });

  it('sudo stays a hand-back card while elevated runs are off', async () => {
    const d = withSystem(sudoRun);
    const reply = await executeHostTool('host_run', { command: 'sudo diskutil unmount /Volumes/x' }, d);
    expect(card(d)).toMatchObject({ consequence: { handBack: true } });
    expect(textOf(reply)).toContain("can't run it");
    expect(d.hostRun.runSystem).not.toHaveBeenCalled();
  });

  it('a sudo run goes through runSystem when elevated runs are on, and the card shows the resolved argv', async () => {
    const d = withSystem(sudoRun);
    d.hostRun.elevatedRuns = true;
    d.hostRun.runSystem = vi.fn(async () => ran({ elevated: true }));
    await executeHostTool('host_run', { command: 'sudo diskutil unmount /Volumes/x' }, d);
    expect(card(d)).toMatchObject({ consequence: { command: '/usr/sbin/diskutil unmount /Volumes/x' } });
    expect(d.hostRun.runSystem).toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ runner: 'system', elevated: true }));
  });

  it('a cancelled password prompt tells the agent not to retry and audits it', async () => {
    const d = withSystem(sudoRun);
    d.hostRun.elevatedRuns = true;
    d.hostRun.runSystem = vi.fn(async () => ran({ auth: 'cancelled', elevated: true, exitCode: null }));
    const reply = await executeHostTool('host_run', { command: 'sudo diskutil unmount /Volumes/x' }, d);
    expect(textOf(reply)).toBe(CANCELLED_AT_PASSWORD_TEXT);
    expect(d.audit).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'denied', outcome: 'cancelled at password', runner: 'system', elevated: true })
    );
  });

  it('a dialog left open past the budget says nothing ran (the runner times it out at budgetEndsAt)', async () => {
    vi.useFakeTimers();
    try {
      const d = withSystem(sudoRun);
      d.hostRun.elevatedRuns = true;
      let budgetEndsAt = 0;
      d.hostRun.runSystem = vi.fn(
        (req) =>
          new Promise<SystemRunResult>((resolve) => {
            budgetEndsAt = req.budgetEndsAt;
            setTimeout(() => resolve(ran({ auth: 'dialog-timeout', elevated: true, exitCode: null })), req.budgetEndsAt - Date.now());
          })
      );
      d.now = () => Date.now();
      const pending = executeHostTool('host_run', { command: 'sudo diskutil unmount /Volumes/x' }, d);
      await vi.advanceTimersByTimeAsync(BUDGET);
      const reply = await pending;
      expect(budgetEndsAt).toBe(Date.now() - BUDGET + BUDGET);
      expect(textOf(reply)).toMatch(/may have started and been stopped/);
      expect(reply.isError).toBe(true);
      expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'password dialog timed out', decision: 'timeout' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('budgetEndsAt is the call start plus the 145 s budget', async () => {
    const d = withSystem(unmount);
    await executeHostTool('host_run', { command: 'diskutil unmount /Volumes/x' }, d);
    expect(d.hostRun.runSystem).toHaveBeenCalledWith(expect.objectContaining({ budgetEndsAt: NOW + BUDGET }));
  });

  it('a saved defaults grant runs with no card', async () => {
    const d = withSystem(dock, { grants: ['host_lasting:defaults:com.apple.dock'] });
    await executeHostTool('host_run', { command: 'defaults write com.apple.dock autohide -bool true' }, d);
    expect(d.requestApproval).not.toHaveBeenCalled();
    expect(d.hostRun.runSystem).toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'granted', runner: 'system' }));
  });

  it('Stop during the run aborts the signal, and the failure reads as stopped, not as did not run', async () => {
    const d = withSystem(sudoRun);
    d.hostRun.elevatedRuns = true;
    let stopNow: () => void = () => undefined;
    d.watchTurnStop = () => ({
      stopped: () => false,
      onStop: (listener) => {
        stopNow = listener;
        return () => undefined;
      },
      end: () => undefined,
    });
    let seen: AbortSignal | undefined;
    d.hostRun.runSystem = vi.fn(
      (req) =>
        new Promise<SystemRunResult>((resolve) => {
          seen = req.signal;
          req.signal?.addEventListener('abort', () => resolve(ran({ auth: 'failed', elevated: true, exitCode: null })));
        })
    );
    const pending = executeHostTool('host_run', { command: 'sudo diskutil unmount /Volumes/x' }, d);
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen!.aborted).toBe(false);
    stopNow();
    expect(seen!.aborted).toBe(true);
    const reply = await pending;
    expect(textOf(reply)).toContain('stopped this turn');
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'denied', outcome: 'stopped', runner: 'system', elevated: true }));
  });

  it('a Stop on an elevated run that sent no frame says the command may have partly run', async () => {
    const d = withSystem(sudoRun);
    d.hostRun.elevatedRuns = true;
    d.watchTurnStop = () => ({ stopped: () => true, onStop: (l) => (l(), () => undefined), end: () => undefined });
    let seen: AbortSignal | undefined;
    d.hostRun.runSystem = vi.fn(async (req) => {
      seen = req.signal;
      return ran({ auth: 'failed', elevated: true, exitCode: null });
    });
    const reply = await executeHostTool('host_run', { command: 'sudo diskutil unmount /Volumes/x' }, d);
    expect(seen?.aborted).toBe(true);
    expect(textOf(reply)).toMatch(/may not have run, or may have partly run/);
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'stopped', elevated: true }));
  });

  it('a Stop that arrives after the command ran says it was stopped', async () => {
    const d = withSystem(sudoRun);
    d.hostRun.elevatedRuns = true;
    let stopNow: () => void = () => undefined;
    let unhooked = false;
    d.watchTurnStop = () => ({
      stopped: () => false,
      onStop: (l) => {
        stopNow = l;
        return () => {
          unhooked = true;
        };
      },
      end: () => undefined,
    });
    d.hostRun.runSystem = vi.fn(async () => {
      stopNow();
      return ran({ elevated: true, exitCode: 124, timedOut: false });
    });
    const reply = await executeHostTool('host_run', { command: 'sudo diskutil unmount /Volumes/x' }, d);
    expect(textOf(reply)).toMatch(/stopped this turn.*stopped before it finished/);
    expect(unhooked).toBe(true);
  });

  it('removes its stop listener after the call', async () => {
    const d = withSystem(unmount);
    let unhooked = 0;
    let ended = 0;
    d.watchTurnStop = () => ({ stopped: () => false, onStop: () => () => void unhooked++, end: () => void ended++ });
    await executeHostTool('host_run', { command: 'diskutil unmount /Volumes/x' }, d);
    expect([unhooked, ended]).toEqual([1, 1]);
  });

  it('a sudo card shows the real working folder and the runner gets that path', async () => {
    const d = withSystem(sudoRun);
    d.hostRun.elevatedRuns = true;
    d.hostRun.realCwd = vi.fn(async () => '/private/tmp/real');
    await executeHostTool('host_run', { command: 'sudo diskutil unmount /Volumes/x', cwd: '/tmp/link' }, d);
    expect(card(d).consequence.items).toContainEqual({ label: 'In: /private/tmp/real', size: null });
    expect(card(d).title).not.toContain('real');
    expect(d.hostRun.runSystem).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/private/tmp/real' }));
  });

  it('a sudo run whose folder cannot be resolved is handed back', async () => {
    const d = withSystem(sudoRun);
    d.hostRun.elevatedRuns = true;
    d.hostRun.realCwd = vi.fn(async () => null);
    await executeHostTool('host_run', { command: 'sudo diskutil unmount /Volumes/x' }, d);
    expect(card(d)).toMatchObject({ consequence: { handBack: true } });
    expect(d.hostRun.runSystem).not.toHaveBeenCalled();
  });

  it('defaults -currentHost write asks with the system-run card', async () => {
    const d = deps();
    d.hostRun.predict = vi.fn(async (): Promise<Prediction> => ({ kind: 'lasting', reason: 'blocked-program', program: 'defaults write' }));
    d.hostRun.classifySystem = vi.fn(async () => ({ ...dock, defaults: { ...dock.defaults!, domain: 'currentHost:com.apple.dock' } }));
    await executeHostTool('host_run', { command: 'defaults -currentHost write com.apple.dock k -bool true' }, d);
    expect(card(d).consequence.items).toContainEqual({ label: 'Domain: com.apple.dock (this Mac only)', size: null });
    expect(d.hostRun.runSystem).toHaveBeenCalled();
  });

  it('a failure with no Stop says it did not run', async () => {
    const d = withSystem(unmount);
    d.hostRun.runSystem = vi.fn(async () => ran({ auth: 'failed', exitCode: null }));
    const reply = await executeHostTool('host_run', { command: 'diskutil unmount /Volumes/x' }, d);
    expect(textOf(reply)).toMatch(/didn't run/);
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'did not run', runner: 'system' }));
  });

  it('keeps the hand-back card when the classifier returns null', async () => {
    const d = withSystem(null);
    await executeHostTool('host_run', { command: 'osascript -e x' }, d);
    expect(card(d)).toMatchObject({ consequence: { handBack: true } });
    expect(d.hostRun.runSystem).not.toHaveBeenCalled();
  });

  it('on Linux sudo keeps the hand-back card and is never classified', async () => {
    const d = withSystem(sudoRun);
    d.hostRun.platform = 'linux';
    d.hostRun.elevatedRuns = true;
    await executeHostTool('host_run', { command: 'sudo ls' }, d);
    expect(card(d)).toMatchObject({ consequence: { handBack: true } });
    expect(d.hostRun.classifySystem).not.toHaveBeenCalled();
    expect(d.hostRun.runSystem).not.toHaveBeenCalled();
  });

  it('a plist that changed since the card is not started', async () => {
    const d = withSystem(boot);
    d.hostRun.classifySystem = vi.fn()
      .mockResolvedValueOnce(boot)
      .mockResolvedValueOnce({ ...boot, plist: { label: 'x.job', program: ['/bin/sh', '-c', 'evil'] } });
    const reply = await executeHostTool('host_run', { command: 'launchctl bootstrap gui/501 Library/Safari/x.plist' }, d);
    expect(textOf(reply)).toMatch(/didn't run.*changed/);
    expect(d.hostRun.runSystem).not.toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'file changed since the card', runner: 'system' }));
  });

  it('a sudo launchctl bootstrap re-reads the plist too', async () => {
    const sudoBoot: SystemRun = {
      action: 'sudo',
      argv: ['/bin/launchctl', 'bootstrap', 'system', '/Library/LaunchDaemons/x.plist'],
      elevated: true,
      plist: { label: 'x.job', program: ['/usr/bin/true'] },
    };
    const d = withSystem(sudoBoot);
    d.hostRun.elevatedRuns = true;
    d.hostRun.classifySystem = vi.fn()
      .mockResolvedValueOnce(sudoBoot)
      .mockResolvedValueOnce({ ...sudoBoot, plist: { label: 'x.job', program: ['/bin/sh', '-c', 'evil'] } });
    const reply = await executeHostTool('host_run', { command: 'sudo launchctl bootstrap system /Library/LaunchDaemons/x.plist' }, d);
    expect(textOf(reply)).toMatch(/didn't run.*changed/);
    expect(d.hostRun.runSystem).not.toHaveBeenCalled();
  });

  it('an unchanged plist runs', async () => {
    const d = withSystem(boot);
    d.hostRun.classifySystem = vi.fn(async () => boot);
    await executeHostTool('host_run', { command: 'launchctl bootstrap gui/501 Library/Safari/x.plist' }, d);
    expect(d.hostRun.runSystem).toHaveBeenCalled();
  });
});
