import { describe, expect, it } from 'vitest';
import { signupRunView, type SignupReport, type SignupRunRecord } from '../providerSignupRuns';

const MIN = 60_000;
const NOW = Date.parse('2026-11-25T12:00:00.000Z');

const report = (over: Partial<SignupReport> = {}): SignupReport => ({
  step: 'key_page',
  status: 'working',
  at: new Date(NOW - MIN).toISOString(),
  ...over,
});

const run = (over: Partial<SignupRunRecord> = {}): SignupRunRecord => ({
  catalogId: 'huggingface',
  sessionId: 'chat-1',
  startedAt: new Date(NOW - 60 * MIN).toISOString(),
  ...over,
});

describe('signupRunView', () => {
  it('reads connected over a running turn', () => {
    expect(signupRunView(run({ connectedAt: new Date(NOW).toISOString() }), ['chat-1'], NOW)).toEqual({
      state: 'connected',
    });
  });

  it('reads unsent for an unsent run with no running turn, running while a turn runs', () => {
    expect(signupRunView(run({ unsent: true }), [], NOW)).toEqual({ state: 'unsent' });
    expect(signupRunView(run({ unsent: true }), ['chat-1'], NOW)).toEqual({ state: 'running' });
  });

  it('reads running with the last report step while a turn runs in the chat', () => {
    expect(signupRunView(run({ lastReport: report() }), ['x', 'chat-1'], NOW)).toEqual({
      state: 'running',
      step: 'key_page',
    });
    expect(signupRunView(run(), ['chat-1'], NOW)).toEqual({ state: 'running' });
  });

  it('reads running for a run under 2 minutes old with no turn and no report', () => {
    const r = run({ startedAt: new Date(NOW - MIN).toISOString() });
    expect(signupRunView(r, [], NOW)).toEqual({ state: 'running' });
  });

  it('reads stopped without a report at 3 minutes', () => {
    const r = run({ startedAt: new Date(NOW - 3 * MIN).toISOString() });
    expect(signupRunView(r, [], NOW)).toEqual({ state: 'stopped', noReport: true });
  });

  it('reads the last waiting report with its reason and next', () => {
    const r = run({ lastReport: report({ status: 'waiting', step: 'verification', reason: 'Code sent', next: 'Paste it' }) });
    expect(signupRunView(r, [], NOW)).toEqual({
      state: 'waiting',
      step: 'verification',
      reason: 'Code sent',
      next: 'Paste it',
    });
  });

  it('reads a stopped report with its reason and next', () => {
    const r = run({ lastReport: report({ status: 'stopped', step: 'account_form', reason: 'Blocked', next: 'Retry' }) });
    expect(signupRunView(r, [], NOW)).toEqual({
      state: 'stopped',
      step: 'account_form',
      reason: 'Blocked',
      next: 'Retry',
    });
  });

  it('reads stopped without a reason when the last report is working and no turn runs', () => {
    expect(signupRunView(run({ lastReport: report() }), [], NOW)).toEqual({
      state: 'stopped',
      noReport: true,
      step: 'key_page',
    });
  });

  it('ignores a running turn on another chat', () => {
    const r = run({ lastReport: report({ status: 'waiting', reason: 'r', next: 'n' }) });
    expect(signupRunView(r, ['chat-2'], NOW).state).toBe('waiting');
  });
});
