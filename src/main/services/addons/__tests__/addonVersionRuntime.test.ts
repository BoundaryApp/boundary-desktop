import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recordDebugLog } from '../../../__tests__/recordDebugLog';

const h = vi.hoisted(() => ({
  kind: 'managed' as 'managed' | 'local',
  root: '/stack' as string | null,
  env: {},
  forget: vi.fn(),
}));
vi.mock('../../assistant/localStackMode', () => ({ stackMode: () => ({ kind: h.kind }) }));
vi.mock('../../assistant/resolveAssistantRoot', () => ({ tryResolveAssistantRoot: () => ({ root: h.root }) }));
vi.mock('../../assistant/stackAccess', () => ({ projectEnvAt: () => h.env }));
vi.mock('../../assistant/stackImagePins', () => ({ forgetAddonVersion: h.forget }));

import { forgetAddonVersionHere } from '../addonVersionRuntime';

beforeEach(() => {
  h.kind = 'managed';
  h.root = '/stack';
  h.forget.mockReset().mockResolvedValue(undefined);
});

describe('forgetAddonVersionHere', () => {
  it('forgets the version on the stack Boundary manages here', async () => {
    await forgetAddonVersionHere('n8n');
    expect(h.forget).toHaveBeenCalledWith('/stack', h.env, 'n8n');
  });

  it('leaves this computer’s records alone for a stack elsewhere or a developer’s checkout', async () => {
    h.root = null;
    await forgetAddonVersionHere('n8n');
    h.root = '/checkout';
    h.kind = 'local';
    await forgetAddonVersionHere('n8n');
    expect(h.forget).not.toHaveBeenCalled();
  });

  it('logs a failure instead of failing a removal whose data is already gone', async () => {
    const lines = recordDebugLog();
    h.forget.mockRejectedValue(new Error('env.sh unset N8N_IMAGE: busy'));
    await expect(forgetAddonVersionHere('n8n')).resolves.toBeUndefined();
    expect(lines).toEqual([
      { area: 'addons', message: 'installed version not forgotten', data: { id: 'n8n', error: 'env.sh unset N8N_IMAGE: busy' } },
    ]);
  });
});
