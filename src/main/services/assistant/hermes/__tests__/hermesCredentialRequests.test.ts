import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerRequest } from '../vendor/json-rpc-channel';
import type { SignupRun } from '../../../providerSignup/signupRuns';
import {
  captureBindingFor,
  clearParkedCredentialRequests,
  dropParkedCredentialRequest,
  listParkedCredentialRequests,
  parkCredentialRequest,
  respondToCredentialRequest,
} from '../hermesCredentialRequests';

const signup = vi.hoisted(() => ({
  runs: [] as SignupRun[],
  stored: {} as Record<string, string>,
  configuredSlots: new Set<string>(),
  markConnected: vi.fn(),
}));

vi.mock('../../../providerSignup/signupRuns', () => ({
  getSignupRuns: () => ({
    record: vi.fn(),
    markConnected: signup.markConnected,
    forSession: (ids: readonly string[]) => signup.runs.find((run) => ids.includes(run.sessionId)) ?? null,
  }),
}));
vi.mock('../hermesSessionIds', () => ({
  storedIdFor: (id: string) => signup.stored[id] ?? id,
}));
vi.mock('../../../onboarding/OpenAiOnboardingStore', () => ({
  slotHasStoredKey: (slot: string) => signup.configuredSlots.has(slot),
}));

const connect = vi.hoisted(() => ({
  requestVault: vi.fn(),
  save: vi.fn(),
  probe: vi.fn(),
}));
vi.mock('../hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({ requestVault: connect.requestVault }),
}));
vi.mock('../../../onboarding/ipcHandlers', () => ({
  saveLlmConnectionChecked: connect.save,
}));
vi.mock('../../../onboarding/probeSlotHealth', () => ({
  probeSlotHealth: connect.probe,
}));

function request(method: string, params: Record<string, unknown>, id = 'rpc-1') {
  const respond = vi.fn();
  const req: ServerRequest = { id, method, params, respond, fail: vi.fn() };
  return { req, respond };
}

describe('hermesCredentialRequests', () => {
  afterEach(() => {
    clearParkedCredentialRequests();
    signup.markConnected.mockClear();
    signup.runs = [];
    signup.stored = {};
    signup.configuredSlots.clear();
    connect.requestVault.mockReset();
    connect.save.mockReset();
    connect.probe.mockReset();
  });

  it('parks a secret request without any value in the event', async () => {
    const { req } = request('secret', {
      session_id: 's1',
      env_var: 'GITHUB_TOKEN',
      prompt: 'Needed to open PRs',
    });
    expect(parkCredentialRequest(req)).toEqual({
      rpcRequestId: 'rpc-1',
      sessionId: 's1',
      kind: 'secret',
      envVar: 'GITHUB_TOKEN',
      prompt: 'Needed to open PRs',
      replayed: false,
    });
  });

  it('rejects requests it cannot show', async () => {
    expect(parkCredentialRequest(request('secret', { session_id: 's1' }).req)).toBeNull();
    expect(parkCredentialRequest(request('vault.save_login', { session_id: 's1' }).req)).toBeNull();
    expect(parkCredentialRequest(request('approval', { session_id: 's1' }).req)).toBeNull();
  });

  it('answers with the value and forgets the request', async () => {
    const { req, respond } = request('secret', { session_id: 's1', env_var: 'X' });
    parkCredentialRequest(req);
    expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', value: 'sk-1' })).toEqual({
      success: true,
    });
    expect(respond).toHaveBeenCalledWith({ value: 'sk-1' });
    expect(listParkedCredentialRequests()).toEqual([]);
  });

  it('answers a skip with an empty value', async () => {
    const { req, respond } = request('vault.code', { session_id: 's1', site: 'x.com' });
    parkCredentialRequest(req);
    await respondToCredentialRequest({ rpcRequestId: 'rpc-1' });
    expect(respond).toHaveBeenCalledWith({ value: '' });
  });

  it('sends a saved login as the JSON Hermes expects', async () => {
    const { req, respond } = request('vault.save_login', {
      session_id: 's1',
      origin: 'https://x.com',
      site: 'x.com',
    });
    parkCredentialRequest(req);
    await respondToCredentialRequest({
      rpcRequestId: 'rpc-1',
      login: { identifier: 'me@x.com', password: 'pw' },
    });
    expect(JSON.parse(respond.mock.calls[0][0].value)).toEqual({
      identifier: 'me@x.com',
      password: 'pw',
    });
  });

  describe('vault.create_login', () => {
    const params = {
      session_id: 's1',
      origin: 'https://app.example.com',
      site: 'app.example.com',
      identifier: 'me@example.com',
      regenerate: false,
    };

    it('parks the request with the site and identifier', () => {
      expect(parkCredentialRequest(request('vault.create_login', params).req)).toEqual({
        rpcRequestId: 'rpc-1',
        sessionId: 's1',
        kind: 'vault.create_login',
        origin: 'https://app.example.com',
        site: 'app.example.com',
        identifier: 'me@example.com',
        regenerate: false,
        replayed: false,
      });
      expect(
        parkCredentialRequest(request('vault.create_login', { ...params, regenerate: true }, 'rpc-2').req)
          ?.regenerate
      ).toBe(true);
    });

    it('refuses a request with no origin', () => {
      expect(parkCredentialRequest(request('vault.create_login', { session_id: 's1' }).req)).toBeNull();
    });

    it('approves a generated password with {"generate": true}', async () => {
      const { req, respond } = request('vault.create_login', params);
      parkCredentialRequest(req);
      expect(
        await respondToCredentialRequest({ rpcRequestId: 'rpc-1', createLogin: { generate: true } })
      ).toEqual({ success: true });
      expect(JSON.parse(respond.mock.calls[0][0].value)).toEqual({ generate: true });
      expect(listParkedCredentialRequests()).toEqual([]);
    });

    it('sends a typed password as {"password": ...}', async () => {
      const { req, respond } = request('vault.create_login', params);
      parkCredentialRequest(req);
      await respondToCredentialRequest({ rpcRequestId: 'rpc-1', createLogin: { password: 'pw-1' } });
      expect(JSON.parse(respond.mock.calls[0][0].value)).toEqual({ password: 'pw-1' });
    });

    it('declines with an empty value', async () => {
      const { req, respond } = request('vault.create_login', params);
      parkCredentialRequest(req);
      await respondToCredentialRequest({ rpcRequestId: 'rpc-1' });
      expect(respond).toHaveBeenCalledWith({ value: '' });
    });

    it('keeps the request open for an empty typed password', async () => {
      const { req, respond } = request('vault.create_login', params);
      parkCredentialRequest(req);
      const res = await respondToCredentialRequest({ rpcRequestId: 'rpc-1', createLogin: { password: '' } });
      expect(res.success).toBe(false);
      expect(respond).not.toHaveBeenCalled();
      expect(listParkedCredentialRequests()).toHaveLength(1);
    });
  });

  describe('vault.capture_secret', () => {
    const params = {
      session_id: 's1',
      origin: 'https://dash.example.com',
      site: 'dash.example.com',
      name: 'EXAMPLE_API_KEY',
      destination: 'env',
      last4: 'a1b2',
      replaces: false,
      capture_id: '',
    };

    it('parks the request with the name, destination and last four, and no value', () => {
      expect(parkCredentialRequest(request('vault.capture_secret', params).req)).toEqual({
        rpcRequestId: 'rpc-1',
        sessionId: 's1',
        kind: 'vault.capture_secret',
        origin: 'https://dash.example.com',
        site: 'dash.example.com',
        name: 'EXAMPLE_API_KEY',
        destination: 'env',
        last4: 'a1b2',
        replaces: false,
        replayed: false,
      });
    });

    it('refuses a request with no name or an unknown destination', () => {
      expect(parkCredentialRequest(request('vault.capture_secret', { ...params, name: '' }).req)).toBeNull();
      expect(
        parkCredentialRequest(request('vault.capture_secret', { ...params, destination: 'disk' }).req)
      ).toBeNull();
    });

    it('approves an env capture with "approve"', async () => {
      const { req, respond } = request('vault.capture_secret', params);
      parkCredentialRequest(req);
      expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true })).toEqual({
        success: true,
      });
      expect(respond).toHaveBeenCalledWith({ value: 'approve' });
    });

    it('declines with an empty value', async () => {
      const { req, respond } = request('vault.capture_secret', params);
      parkCredentialRequest(req);
      await respondToCredentialRequest({ rpcRequestId: 'rpc-1' });
      expect(respond).toHaveBeenCalledWith({ value: '' });
    });

    it('refuses a viewer capture outside a sign-up run, and keeps it open for a decline', async () => {
      const { req, respond } = request('vault.capture_secret', {
        ...params,
        destination: 'viewer',
        capture_id: 'capture_1',
      });
      parkCredentialRequest(req);
      expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true })).toEqual({
        success: false,
        error: "This key can't be connected here.",
      });
      expect(respond).not.toHaveBeenCalled();
      expect(connect.requestVault).not.toHaveBeenCalled();
      expect(listParkedCredentialRequests()).toHaveLength(1);
      await respondToCredentialRequest({ rpcRequestId: 'rpc-1' });
      expect(respond).toHaveBeenCalledWith({ value: '' });
    });
  });

  describe('vault.capture_secret from a sign-up run', () => {
    const CAPTURE_ID = `capture_${'0123456789abcdef'.repeat(2)}`;
    const viewer = {
      session_id: 'runtime-1',
      origin: 'https://huggingface.co',
      site: 'huggingface.co',
      name: 'HF_TOKEN',
      destination: 'viewer',
      last4: 'a1b2',
      replaces: false,
      capture_id: CAPTURE_ID,
    };
    const startRun = () => {
      signup.runs = [{ sessionId: 'stored-1', catalogId: 'huggingface', startedAt: '2026-11-25T10:00:00.000Z' }];
      signup.stored = { 'runtime-1': 'stored-1' };
    };

    it('offers the catalog entry for a viewer capture from a run, without the capture id', () => {
      startRun();
      const event = parkCredentialRequest(request('vault.capture_secret', viewer).req);
      expect(event?.signup).toEqual({ catalogId: 'huggingface', displayName: 'Hugging Face', replaces: false });
      expect(event?.signupRefusal).toBeUndefined();
      expect(JSON.stringify(event)).not.toContain(CAPTURE_ID);
      expect(JSON.stringify(listParkedCredentialRequests())).not.toContain(CAPTURE_ID);
    });

    it('says it replaces a key when the slot already holds one', () => {
      startRun();
      signup.configuredSlots.add('provider:huggingface');
      const event = parkCredentialRequest(request('vault.capture_secret', viewer).req);
      expect(event?.signup?.replaces).toBe(true);
    });

    it('says why a capture outside a run cannot be connected', () => {
      const event = parkCredentialRequest(request('vault.capture_secret', viewer).req);
      expect(event?.signup).toBeUndefined();
      expect(event?.signupRefusal).toBe(
        "This chat isn't a sign-up Boundary started, so the key can't be connected from here."
      );
      expect(JSON.stringify(event)).not.toContain(CAPTURE_ID);
    });

    it('leaves an env capture with neither field', () => {
      startRun();
      const event = parkCredentialRequest(
        request('vault.capture_secret', { ...viewer, destination: 'env', capture_id: '' }).req
      );
      expect(event).not.toHaveProperty('signup');
      expect(event).not.toHaveProperty('signupRefusal');
      expect(captureBindingFor('rpc-1')).toBeNull();
    });

    it('gives the binding while parked and forgets it once answered', async () => {
      startRun();
      parkCredentialRequest(request('vault.capture_secret', viewer).req);
      expect(captureBindingFor('rpc-1')).toMatchObject({ ok: true, captureId: CAPTURE_ID });
      await respondToCredentialRequest({ rpcRequestId: 'rpc-1' });
      expect(captureBindingFor('rpc-1')).toBeNull();
    });

    it('forgets the binding when Hermes withdraws the request or the connection drops', () => {
      startRun();
      parkCredentialRequest(request('vault.capture_secret', viewer).req);
      dropParkedCredentialRequest('rpc-1');
      expect(captureBindingFor('rpc-1')).toBeNull();
      parkCredentialRequest(request('vault.capture_secret', viewer, 'rpc-2').req);
      clearParkedCredentialRequests();
      expect(captureBindingFor('rpc-2')).toBeNull();
    });

    it('recomputes the binding when asked, so a run that ended no longer binds', () => {
      startRun();
      parkCredentialRequest(request('vault.capture_secret', viewer).req);
      signup.runs = [];
      expect(captureBindingFor('rpc-1')).toEqual({
        ok: false,
        reason: "This chat isn't a sign-up Boundary started, so the key can't be connected from here.",
      });
    });

    describe('Connect', () => {
      const KEY = 'hf_secretTOKENvalue123';
      const okConnect = () => {
        connect.requestVault.mockResolvedValue({ name: 'HF_TOKEN', origin: 'https://huggingface.co', value: KEY });
        connect.save.mockResolvedValue({ success: true, status: { appDefault: null } });
        connect.probe.mockResolvedValue({ success: true, health: 'reachable', status: { appDefault: null } });
      };

      it('answers approve first, then takes the key and connects it', async () => {
        startRun();
        okConnect();
        const order: string[] = [];
        const respond = vi.fn(() => {
          order.push('answer');
        });
        connect.requestVault.mockImplementation(async () => {
          order.push('take');
          return { name: 'HF_TOKEN', origin: 'https://huggingface.co', value: KEY };
        });
        parkCredentialRequest(request('vault.capture_secret', viewer).req, respond);
        const result = await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true });
        expect(respond).toHaveBeenCalledWith({ value: 'approve' });
        expect(order).toEqual(['answer', 'take']);
        expect(connect.requestVault).toHaveBeenCalledWith('vault.take', { id: CAPTURE_ID, session_id: 'runtime-1' });
        expect(connect.save).toHaveBeenCalledWith(
          expect.objectContaining({ apiKey: KEY, slot: 'provider:huggingface', makeDefault: false })
        );
        expect(result).toEqual({
          success: true,
          signupConnect: {
            ok: true,
            catalogId: 'huggingface',
            displayName: 'Hugging Face',
            health: 'reachable',
            isDefault: false,
          },
        });
        expect(signup.markConnected).toHaveBeenCalledWith(['runtime-1', 'stored-1']);
        expect(JSON.stringify(result)).not.toContain(KEY);
        expect(JSON.stringify(result)).not.toContain(CAPTURE_ID);
        expect(listParkedCredentialRequests()).toEqual([]);
      });

      it('answers a second Connect for the same request with not-pending and takes once', async () => {
        startRun();
        okConnect();
        let releaseAnswer: () => void = () => {};
        const respond = vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseAnswer = resolve;
            })
        );
        parkCredentialRequest(request('vault.capture_secret', viewer).req, respond);
        const first = respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true });
        // The first approve is on its way to Hermes and the request is still parked.
        await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
        const second = await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true });
        expect(second).toMatchObject({ success: false, errorCode: 'not-pending' });
        releaseAnswer();
        expect(await first).toMatchObject({ success: true, signupConnect: { ok: true } });
        expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true })).toMatchObject({
          errorCode: 'not-pending',
        });
        expect(respond).toHaveBeenCalledTimes(1);
        expect(connect.requestVault).toHaveBeenCalledTimes(1);
      });

      it('refuses when Hermes withdrew the request while Connect was starting', async () => {
        startRun();
        okConnect();
        const { req, respond } = request('vault.capture_secret', viewer);
        parkCredentialRequest(req);
        const pending = respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true });
        dropParkedCredentialRequest('rpc-1');
        expect(await pending).toMatchObject({ success: false, errorCode: 'not-pending' });
        expect(respond).not.toHaveBeenCalled();
        expect(connect.requestVault).not.toHaveBeenCalled();
      });

      it('refuses a run that ended between parking and answering, before sending anything', async () => {
        startRun();
        const { req, respond } = request('vault.capture_secret', viewer);
        parkCredentialRequest(req);
        signup.runs = [];
        expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true })).toEqual({
          success: false,
          error: "This key can't be connected here.",
        });
        expect(respond).not.toHaveBeenCalled();
        expect(connect.requestVault).not.toHaveBeenCalled();
        expect(listParkedCredentialRequests()).toHaveLength(1);
      });

      it('refuses a capture with the wrong name before sending anything', async () => {
        startRun();
        const { req, respond } = request('vault.capture_secret', { ...viewer, name: 'OTHER_TOKEN' });
        parkCredentialRequest(req);
        const result = await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true });
        expect(result).toEqual({ success: false, error: "This key can't be connected here." });
        expect(respond).not.toHaveBeenCalled();
        expect(listParkedCredentialRequests()).toHaveLength(1);
      });

      it('declines with an empty value and takes nothing', async () => {
        startRun();
        const { req, respond } = request('vault.capture_secret', viewer);
        parkCredentialRequest(req);
        expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1' })).toEqual({ success: true });
        expect(respond).toHaveBeenCalledWith({ value: '' });
        expect(connect.requestVault).not.toHaveBeenCalled();
      });

      it('takes nothing when the answer cannot be sent', async () => {
        startRun();
        okConnect();
        parkCredentialRequest(request('vault.capture_secret', viewer).req, () => {
          throw new Error('socket gone');
        });
        expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true })).toEqual({
          success: false,
          error: 'socket gone',
        });
        expect(connect.requestVault).not.toHaveBeenCalled();
        expect(listParkedCredentialRequests()).toHaveLength(1);
      });

      it('returns the connect failure with the answer sent', async () => {
        startRun();
        okConnect();
        connect.requestVault.mockResolvedValue({ name: 'OTHER', origin: 'https://huggingface.co', value: KEY });
        parkCredentialRequest(request('vault.capture_secret', viewer).req);
        const answered = await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true });
        expect(answered).toEqual({
          success: true,
          signupConnect: {
            ok: false,
            catalogId: 'huggingface',
            displayName: 'Hugging Face',
            error: 'Hermes handed back something other than the key, so nothing was saved.',
          },
        });
        expect(signup.markConnected).not.toHaveBeenCalled();
        expect(connect.save).not.toHaveBeenCalled();
        expect(JSON.stringify(answered)).not.toContain(KEY);
      });
    });

    it('gives no binding for a request that is not a capture', () => {
      parkCredentialRequest(request('secret', { session_id: 's1', env_var: 'X' }).req);
      expect(captureBindingFor('rpc-1')).toBeNull();
      expect(captureBindingFor('nope')).toBeNull();
    });
  });

  it('keeps the request open when the answer is invalid', async () => {
    const { req, respond } = request('secret', { session_id: 's1', env_var: 'X' });
    parkCredentialRequest(req);
    expect((await respondToCredentialRequest({ rpcRequestId: 'rpc-1', value: '' })).success).toBe(false);
    expect(
      (await respondToCredentialRequest({ rpcRequestId: 'rpc-1', value: 'x'.repeat(16 * 1024 + 1) })).success
    ).toBe(false);
    expect(respond).not.toHaveBeenCalled();
    expect(listParkedCredentialRequests()).toHaveLength(1);
  });

  it('keeps the request and reports failure when the answer cannot be sent', async () => {
    const req: ServerRequest = { id: 'rpc-1', method: 'secret', params: { session_id: 's1', env_var: 'X' }, respond: vi.fn(), fail: vi.fn() };
    parkCredentialRequest(req, () => {
      throw new Error('socket gone');
    });
    expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', value: 'v' })).toEqual({
      success: false,
      error: 'socket gone',
    });
    expect(listParkedCredentialRequests()).toHaveLength(1);
  });

  it('refuses an unknown request id as not pending', async () => {
    const result = await respondToCredentialRequest({ rpcRequestId: 'nope', value: 'v' });
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('not-pending');
  });
});
