import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerRequest } from '../vendor/json-rpc-channel';
import type { CatalogProviderId } from '../../../../../shared/providerCatalog';
import {
  captureBindingFor,
  clearParkedCredentialRequests,
  dropParkedCredentialRequest,
  listParkedCredentialRequests,
  parkCredentialRequest,
  respondToCredentialRequest,
} from '../hermesCredentialRequests';

const signup = vi.hoisted(() => ({
  runs: [] as Array<{ sessionId: string; catalogId: CatalogProviderId }>,
  stored: {} as Record<string, string>,
  configuredSlots: new Set<string>(),
  connect: vi.fn(),
}));

vi.mock('../../../providerSignup/signupRunHost', () => ({
  getSignupRunHost: () => ({
    runForSession: (ids: readonly string[]) => {
      const run = signup.runs.find((r) => ids.includes(r.sessionId));
      return run ? { catalogId: run.catalogId } : null;
    },
    connect: signup.connect,
  }),
}));
vi.mock('../hermesSessionIds', () => ({
  storedIdFor: (id: string) => signup.stored[id] ?? id,
}));
vi.mock('../../../onboarding/OpenAiOnboardingStore', () => ({
  slotHasStoredKey: (slot: string) => signup.configuredSlots.has(slot),
}));

const keys = vi.hoisted(() => ({
  here: false,
  saved: {} as Record<string, { host: string; placeholder: string }>,
  saves: [] as Array<Record<string, unknown>>,
  agent: null as string | null,
  next: 1,
}));
vi.mock('../../../integrationKeys/integrationKeysService', () => ({
  integrationKeysHere: () => keys.here,
  savedKeySummary: (name: string) => (keys.saved[name] ? { host: keys.saved[name].host } : null),
  savedKeyFor: async (name: string) => keys.saved[name] ?? null,
  saveKeyFromCard: async (input: { name: string; host: string; placement: { kind: string; name?: string }; key: string; agent: string | null }) => {
    if (!/^[a-z0-9.-]+\.[a-z]+$/.test(input.host.trim())) throw new Error('Enter a site name such as api.example.com.');
    if (input.placement.kind !== 'bearer' && input.placement.name === 'Host') throw new Error('bad name');
    keys.saves.push(input);
    const placeholder = `bdk_${String(keys.next++).padStart(43, '0')}`;
    keys.saved[input.name] = { host: input.host, placeholder };
    return { placeholder };
  },
}));
const loginSaves = vi.hoisted(() => ({ sent: vi.fn(), undo: vi.fn(), choose: vi.fn(), options: vi.fn() }));
vi.mock('../../loginSaves/loginSavesRuntime', () => ({ getLoginSaves: () => loginSaves }));
vi.mock('../hermesAgentStore', () => ({
  getSessionAgentSlug: () => keys.agent,
}));

function request(method: string, params: Record<string, unknown>, id = 'rpc-1') {
  const respond = vi.fn();
  const req: ServerRequest = { id, method, params, respond, fail: vi.fn() };
  return { req, respond };
}

describe('hermesCredentialRequests', () => {
  afterEach(() => {
    clearParkedCredentialRequests();
    signup.connect.mockReset();
    signup.runs = [];
    signup.stored = {};
    signup.configuredSlots.clear();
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
      keysHere: false,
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

    it('keeps the Bitwarden choice from Hermes, and records it before the answer goes', async () => {
      signup.stored = { s1: 'stored-1' };
      const { req, respond } = request('vault.create_login', params);
      loginSaves.choose.mockImplementationOnce(() => {
        expect(respond).not.toHaveBeenCalled();
        return loginSaves;
      });
      parkCredentialRequest(req);
      const bitwarden = { account: 'personal', chat: 'stored-1' };
      await respondToCredentialRequest({ rpcRequestId: 'rpc-1', createLogin: { generate: true }, bitwarden });
      expect(loginSaves.choose).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 's1', storedId: 'stored-1', origin: params.origin, identifier: params.identifier, regenerate: false }),
        bitwarden
      );
      expect(respond).toHaveBeenCalledWith({ value: '{"generate":true}' });
      expect(loginSaves.sent).toHaveBeenCalledTimes(1);
      expect(loginSaves.undo).not.toHaveBeenCalled();
    });

    it('still answers Hermes when the Bitwarden choice can’t be recorded', async () => {
      loginSaves.choose.mockImplementationOnce(() => {
        throw new Error('ENOSPC');
      });
      const { req, respond } = request('vault.create_login', params);
      parkCredentialRequest(req);
      const bitwarden = { account: 'personal', chat: null as string | null };
      const result = await respondToCredentialRequest({ rpcRequestId: 'rpc-1', createLogin: { generate: true }, bitwarden });
      expect(result).toEqual({ success: true });
      expect(respond).toHaveBeenCalledWith({ value: '{"generate":true}' });
    });

    it('drops the Bitwarden choice when the answer can’t be sent, and ignores one on a decline', async () => {
      loginSaves.choose.mockReset().mockReturnValue(loginSaves);
      loginSaves.sent.mockReset();
      const { req } = request('vault.create_login', params);
      parkCredentialRequest(req, () => {
        throw new Error('gone');
      });
      const bitwarden = { account: 'personal', chat: null as string | null };
      await respondToCredentialRequest({ rpcRequestId: 'rpc-1', bitwarden });
      expect(loginSaves.choose).not.toHaveBeenCalled();
      await respondToCredentialRequest({ rpcRequestId: 'rpc-1', createLogin: { generate: true }, bitwarden });
      expect(loginSaves.undo).toHaveBeenCalledTimes(1);
      expect(loginSaves.sent).not.toHaveBeenCalled();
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
      expect(signup.connect).not.toHaveBeenCalled();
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
      signup.runs = [{ sessionId: 'stored-1', catalogId: 'huggingface' }];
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
      const okConnect = () => {
        signup.connect.mockResolvedValue({
          ok: true,
          catalogId: 'huggingface',
          displayName: 'Hugging Face',
          health: 'reachable',
          isDefault: false,
        });
      };

      it('answers approve first, then hands the capture id to the run and returns its outcome', async () => {
        startRun();
        okConnect();
        const order: string[] = [];
        const respond = vi.fn(() => {
          order.push('answer');
        });
        signup.connect.mockImplementation(async () => {
          order.push('connect');
          return { ok: true, catalogId: 'huggingface', displayName: 'Hugging Face', health: 'reachable', isDefault: false };
        });
        parkCredentialRequest(request('vault.capture_secret', viewer).req, respond);
        const result = await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true });
        expect(respond).toHaveBeenCalledWith({ value: 'approve' });
        expect(order).toEqual(['answer', 'connect']);
        expect(signup.connect).toHaveBeenCalledWith(['runtime-1', 'stored-1'], {
          captureId: CAPTURE_ID,
          slotHadKey: false,
        });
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
        expect(JSON.stringify(result)).not.toContain(CAPTURE_ID);
        expect(listParkedCredentialRequests()).toEqual([]);
      });

      it('tells the run the slot already held a key when the card said it replaces one', async () => {
        startRun();
        okConnect();
        signup.configuredSlots.add('provider:huggingface');
        parkCredentialRequest(request('vault.capture_secret', viewer).req);
        await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true });
        expect(signup.connect).toHaveBeenCalledWith(expect.anything(), { captureId: CAPTURE_ID, slotHadKey: true });
      });

      it('names the provider on a refusal from the host', async () => {
        startRun();
        signup.connect.mockResolvedValue({ ok: false, error: "This chat isn't a sign-up Boundary started, so the key can't be connected from here." });
        parkCredentialRequest(request('vault.capture_secret', viewer).req);
        expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true })).toEqual({
          success: true,
          signupConnect: {
            ok: false,
            catalogId: 'huggingface',
            displayName: 'Hugging Face',
            error: "This chat isn't a sign-up Boundary started, so the key can't be connected from here.",
          },
        });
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
        expect(signup.connect).toHaveBeenCalledTimes(1);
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
        expect(signup.connect).not.toHaveBeenCalled();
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
        expect(signup.connect).not.toHaveBeenCalled();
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
        expect(signup.connect).not.toHaveBeenCalled();
        expect(listParkedCredentialRequests()).toHaveLength(1);
      });

      it('returns the run\'s failure with the answer sent', async () => {
        startRun();
        const failure = {
          ok: false,
          catalogId: 'huggingface',
          displayName: 'Hugging Face',
          error: 'Hermes handed back something other than the key, so nothing was saved.',
        };
        signup.connect.mockResolvedValue(failure);
        parkCredentialRequest(request('vault.capture_secret', viewer).req);
        expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', approve: true })).toEqual({
          success: true,
          signupConnect: failure,
        });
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

describe('secret requests and integration keys (ADR 0082)', () => {
  afterEach(() => {
    clearParkedCredentialRequests();
    keys.here = false;
    keys.saved = {};
    keys.saves = [];
    keys.agent = null;
  });

  const secret = (id = 'rpc-1', metadata: Record<string, unknown> = {}) =>
    request('secret', { session_id: 's1', env_var: 'EXAMPLE_KEY', prompt: 'p', metadata }, id);

  it('parks helpHost from an https help URL, savedKey and keysHere', () => {
    keys.here = true;
    keys.saved.EXAMPLE_KEY = { host: 'api.example.com', placeholder: 'bdk_x' };
    const event = parkCredentialRequest(secret('rpc-1', { skill_name: 's', help: 'https://dash.example.com/k' }).req);
    expect(event).toMatchObject({ helpHost: 'dash.example.com', savedKey: { host: 'api.example.com' }, keysHere: true });
    expect(JSON.stringify(event)).not.toContain('bdk_');
  });

  it('keysHere is false and no helpHost for prose help', () => {
    const event = parkCredentialRequest(secret('rpc-1', { help: 'See your account page' }).req);
    expect(event?.keysHere).toBe(false);
    expect(event?.helpHost).toBeUndefined();
    expect(event?.savedKey).toBeUndefined();
  });

  it('keys here: saves the key and answers Hermes with the placeholder', async () => {
    keys.here = true;
    keys.agent = 'researcher';
    const { req, respond } = secret();
    parkCredentialRequest(req);
    const result = await respondToCredentialRequest({
      rpcRequestId: 'rpc-1',
      value: 'sk-real',
      integrationKey: { host: 'api.example.com', placement: { kind: 'bearer' } },
    });
    expect(result).toEqual({ success: true });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0][0].value).toMatch(/^bdk_/);
    expect(JSON.stringify(respond.mock.calls)).not.toContain('sk-real');
    expect(keys.saves[0]).toMatchObject({ name: 'EXAMPLE_KEY', host: 'api.example.com', key: 'sk-real', agent: 'researcher' });
  });

  it('useSaved answers with the stored placeholder and needs no value', async () => {
    keys.here = true;
    keys.saved.EXAMPLE_KEY = { host: 'api.example.com', placeholder: 'bdk_saved' };
    const { req, respond } = secret();
    parkCredentialRequest(req);
    expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', integrationKey: { useSaved: true } })).toEqual({ success: true });
    expect(respond).toHaveBeenCalledWith({ value: 'bdk_saved' });
  });

  it('useSaved fails when nothing is saved, and the request stays parked', async () => {
    keys.here = true;
    const { req, respond } = secret();
    parkCredentialRequest(req);
    expect(await respondToCredentialRequest({ rpcRequestId: 'rpc-1', integrationKey: { useSaved: true } })).toMatchObject({ success: false });
    expect(respond).not.toHaveBeenCalled();
    expect(listParkedCredentialRequests()).toHaveLength(1);
  });

  it.each([
    ['no integrationKey', { value: 'sk-real' }],
    ['an invalid host', { value: 'sk-real', integrationKey: { host: 'localhost', placement: { kind: 'bearer' as const } } }],
    ['an invalid placement name', { value: 'sk-real', integrationKey: { host: 'api.example.com', placement: { kind: 'header' as const, name: 'Host' } } }],
    ['no value', { integrationKey: { host: 'api.example.com', placement: { kind: 'bearer' as const } } }],
  ])('keys here, %s: refused, nothing answered, still parked', async (_label, extra) => {
    keys.here = true;
    const { req, respond } = secret();
    parkCredentialRequest(req);
    const result = await respondToCredentialRequest({ rpcRequestId: 'rpc-1', ...extra });
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(respond).not.toHaveBeenCalled();
    expect(listParkedCredentialRequests()).toHaveLength(1);
  });

  it('keys here: Skip still answers an empty value', async () => {
    keys.here = true;
    const { req, respond } = secret();
    parkCredentialRequest(req);
    await respondToCredentialRequest({ rpcRequestId: 'rpc-1' });
    expect(respond).toHaveBeenCalledWith({ value: '' });
  });

  it('keys not here: answers the real value as today and refuses integrationKey', async () => {
    const first = secret('rpc-1');
    parkCredentialRequest(first.req);
    const refused = await respondToCredentialRequest({
      rpcRequestId: 'rpc-1',
      value: 'sk-real',
      integrationKey: { host: 'api.example.com', placement: { kind: 'bearer' } },
    });
    expect(refused.success).toBe(false);
    expect(first.respond).not.toHaveBeenCalled();
    await respondToCredentialRequest({ rpcRequestId: 'rpc-1', value: 'sk-real' });
    expect(first.respond).toHaveBeenCalledWith({ value: 'sk-real' });
    expect(keys.saves).toEqual([]);
  });

  it('a second save for the same name replaces the binding', async () => {
    keys.here = true;
    const a = secret('rpc-a');
    const b = secret('rpc-b');
    parkCredentialRequest(a.req);
    parkCredentialRequest(b.req);
    const integrationKey = { host: 'api.example.com', placement: { kind: 'bearer' as const } };
    await respondToCredentialRequest({ rpcRequestId: 'rpc-a', value: 'k1', integrationKey });
    await respondToCredentialRequest({ rpcRequestId: 'rpc-b', value: 'k2', integrationKey });
    expect(keys.saves).toHaveLength(2);
    expect(Object.keys(keys.saved)).toEqual(['EXAMPLE_KEY']);
    expect(b.respond.mock.calls[0][0].value).toBe(keys.saved.EXAMPLE_KEY.placeholder);
  });
});
