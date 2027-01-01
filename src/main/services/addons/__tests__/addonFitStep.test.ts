import { describe, expect, it, vi } from 'vitest';
import type { AddonFit } from '../../../../shared/addonFit';
import type { AddonId } from '../../../../shared/types/addons';
import { ADDON_ENTRIES } from '../addonCatalog';
import { checkFitMakingRoom } from '../addonFitStep';
import { Cancelled } from '../addonRunState';

const fits: AddonFit = { verdict: 'ok', memory: 'ok', disk: 'ok', port: 'ok', freeMiB: 4096, suggestedEngineMiB: null };
const short: AddonFit = { ...fits, verdict: 'over', memory: 'over', freeMiB: 100, suggestedEngineMiB: 10240 };

function setup(first: AddonFit, options: { id?: AddonId; asked?: boolean; canMakeRoom?: boolean } = {}) {
  const { id = 'lightrag', asked = true, canMakeRoom = true } = options;
  const checkFit = vi.fn(async () => fits).mockResolvedValueOnce(first);
  const makeRoom = vi.fn(async () => undefined);
  const report = vi.fn();
  const run = new AbortController();
  const step = () =>
    checkFitMakingRoom(ADDON_ENTRIES[id], { checkFit, ...(canMakeRoom ? { makeRoom } : {}) }, { makeRoom: asked }, run.signal, report);
  return { checkFit, makeRoom, report, run, step };
}

describe('checkFitMakingRoom', () => {
  it.each<AddonId>(['twenty', 'actual', 'bitwarden', 'n8n', 'lightrag'])('makes room for %s at the size the check gave, then checks again', async (id) => {
    const { step, makeRoom, report, run } = setup(short, { id });
    expect(await step()).toEqual(fits);
    expect(makeRoom).toHaveBeenCalledExactlyOnceWith(ADDON_ENTRIES[id], 10240, run.signal);
    expect(report).toHaveBeenCalledWith({ step: 'check', detail: 'Making room in the container engine…' });
  });

  it.each<[string, AddonFit, { asked?: boolean; canMakeRoom?: boolean }]>([
    ['it wasn’t asked', short, { asked: false }],
    ['the add-on fits already', fits, {}],
    ['the engine can’t grow (system Docker, or a Mac with no memory to spare)', { ...short, suggestedEngineMiB: null }, {}],
    ['the port would still stop it', { ...short, port: 'over' }, {}],
    ['the disk would still stop it', { ...short, disk: 'over' }, {}],
    ['the add-on’s Get doesn’t make room', short, { canMakeRoom: false }],
  ])('restarts nothing when %s', async (_why, first, options) => {
    const { step, makeRoom, checkFit } = setup(first, options);
    expect(await step()).toEqual(first);
    expect(makeRoom).not.toHaveBeenCalled();
    expect(checkFit).toHaveBeenCalledTimes(1);
  });

  it('ends cancelled, restarting nothing, when Cancel came during the check', async () => {
    const { step, makeRoom, run } = setup(short);
    run.abort();
    await expect(step()).rejects.toBeInstanceOf(Cancelled);
    expect(makeRoom).not.toHaveBeenCalled();
  });
});
