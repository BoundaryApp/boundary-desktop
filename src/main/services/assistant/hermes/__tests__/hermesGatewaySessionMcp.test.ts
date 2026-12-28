import { describe, expect, it, vi } from 'vitest';
import { HermesGatewaySession } from '../hermesGatewaySession';
import type { JsonRpcGatewayClient } from '../vendor';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: (): Electron.BrowserWindow[] => [] } }));

describe('reloadMcp', () => {
  it('confirms the reload, which Hermes otherwise answers with a question instead of reloading', async () => {
    const request = vi.fn(async () => ({ status: 'reloaded' }));
    const session = new HermesGatewaySession();
    vi.spyOn(session, 'ensureConnected').mockResolvedValue({ request } as unknown as JsonRpcGatewayClient);
    await session.reloadMcp();
    expect(request).toHaveBeenCalledExactlyOnceWith('reload.mcp', { confirm: true });
  });
});
