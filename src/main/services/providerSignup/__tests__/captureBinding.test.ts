import { describe, expect, it } from 'vitest';
import { bindCapture } from '../captureBinding';
import type { CatalogProviderId } from '../../../../shared/providerCatalog';

const CAPTURE_ID = `capture_${'0123456789abcdef'.repeat(2)}`;
type SignupRun = { sessionId: string; catalogId: CatalogProviderId };
const RUN: SignupRun = { sessionId: 'stored-1', catalogId: 'huggingface' };

const NO_RUN = "This chat isn't a sign-up Boundary started, so the key can't be connected from here.";
const NO_ID = "Hermes didn't say where it stored the key. Update the agent stack and try again.";
const hostRefusal = (host: string) =>
  `The key is on ${host}, not on Hugging Face's key page at huggingface.co.`;

function deps(runs: SignupRun[] = [RUN], stored: Record<string, string> = {}) {
  return {
    runFor: (ids: string[]) => {
      const run = runs.find((r) => ids.includes(r.sessionId));
      return run ? { catalogId: run.catalogId } : null;
    },
    durableId: (id: string) => stored[id] ?? id,
  };
}

const capture = {
  sessionId: 'stored-1',
  name: 'HF_TOKEN',
  origin: 'https://huggingface.co',
  destination: 'viewer',
  captureId: CAPTURE_ID,
};

describe('bindCapture', () => {
  it('binds a viewer capture from a sign-up run with the right name and host', () => {
    const binding = bindCapture(capture, deps());
    expect(binding).toMatchObject({ ok: true, captureId: CAPTURE_ID });
    expect(binding.ok && binding.entry.id).toBe('huggingface');
  });

  it('finds the run through the stored id when Hermes sends the runtime id', () => {
    const binding = bindCapture({ ...capture, sessionId: 'runtime-1' }, deps([RUN], { 'runtime-1': 'stored-1' }));
    expect(binding.ok).toBe(true);
  });

  it('refuses a key on another host, naming the expected one', () => {
    for (const [origin, host] of [
      ['https://evil.huggingface.co', 'evil.huggingface.co'],
      ['https://huggingface.co.evil.test', 'huggingface.co.evil.test'],
      ['https://huggingface.co:8080', 'huggingface.co:8080'],
    ]) {
      expect(bindCapture({ ...capture, origin }, deps())).toEqual({ ok: false, reason: hostRefusal(host) });
    }
  });

  it('refuses a key page served over plain http, quoting the origin', () => {
    expect(bindCapture({ ...capture, origin: 'http://huggingface.co' }, deps())).toEqual({
      ok: false,
      reason: hostRefusal('http://huggingface.co'),
    });
  });

  it('refuses an origin it cannot read, quoting it as given', () => {
    expect(bindCapture({ ...capture, origin: 'not a url' }, deps())).toEqual({
      ok: false,
      reason: hostRefusal('not a url'),
    });
  });

  it('refuses a key saved under another name', () => {
    expect(bindCapture({ ...capture, name: 'OTHER_KEY' }, deps())).toEqual({
      ok: false,
      reason: "Boundary expects Hugging Face's key as HF_TOKEN, not OTHER_KEY.",
    });
  });

  it('refuses a missing or malformed capture id before looking at the run', () => {
    for (const captureId of ['', 'capture_xyz', undefined, `${CAPTURE_ID}0`, CAPTURE_ID.toUpperCase()]) {
      expect(bindCapture({ ...capture, captureId }, deps())).toEqual({ ok: false, reason: NO_ID });
    }
  });

  it('refuses a capture outside any run without naming a provider', () => {
    expect(bindCapture({ ...capture, sessionId: 'other' }, deps())).toEqual({ ok: false, reason: NO_RUN });
    expect(bindCapture({ ...capture, sessionId: 'other', name: 'X', origin: 'https://x.test' }, deps())).toEqual({
      ok: false,
      reason: NO_RUN,
    });
  });

  it('never binds a capture that is not for the viewer', () => {
    const binding = bindCapture({ ...capture, destination: 'env' }, deps());
    expect(binding.ok).toBe(false);
  });
});
