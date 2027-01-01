import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { load } from 'js-yaml';

type Overlay = { services: Record<string, { init?: boolean; environment?: string[] } | null> };

// Compose's `!override` and `!reset` tags aren't YAML js-yaml knows; the values under them parse
// the same without the tag.
const overlay = load(
  readFileSync(path.join(__dirname, '../../../../../resources/assistant/docker-compose.boundary.yml'), 'utf8')
    .replaceAll(/!(override|reset)\b/g, '')
) as Overlay;

// Each of these runs Python or the opencode binary as PID 1 with no SIGTERM handler, so
// without an init `compose stop` waited 10 seconds and killed it (exit 137). Seen on quit
// on 2026-11-25; a stop of the gptr-mcp and opencode images took 12–13 s without --init and
// 2–4 s with it.
const IGNORES_SIGTERM_AS_PID_1 = ['llm-proxy', 'search-gate', 'gptr-mcp', 'opencode', 'sql-mcp-ro', 'sql-mcp-rw'];

describe('docker-compose.boundary.yml', () => {
  it.each(IGNORES_SIGTERM_AS_PID_1)('runs %s under the engine’s init so it stops on SIGTERM', (service) => {
    expect(overlay.services[service]?.init).toBe(true);
  });

  it('lets OpenCode use only the local provider, whether or not it can read its config file', () => {
    const line = overlay.services.opencode?.environment?.find((entry) => entry.startsWith('OPENCODE_CONFIG_CONTENT='));
    expect(JSON.parse(line?.slice('OPENCODE_CONFIG_CONTENT='.length) ?? 'null')).toEqual({ enabled_providers: ['local'] });
  });
});
