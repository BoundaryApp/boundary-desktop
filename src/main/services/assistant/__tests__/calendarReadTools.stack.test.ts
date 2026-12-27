/**
 * Stack contract: `read_tools` on Boundary's untrusted calendar entries (CR 0059 R1, stack
 * v0.3.24, `compose/hermes/patch-mcp-read-tools.py`). Runs only under `bun run test:stack`.
 *
 * Boundary writes the key when the stack checkout has the overlay. This case checks that the
 * running Hermes agrees: it has the overlay exactly when the checkout does, its config validation
 * accepts the key, and the overlay's own reader, given the entries Boundary builds, lists the
 * read tools and no change tool. Read-only in the container: the program imports Hermes's modules
 * and writes nothing. The full gate (a listed read runs without the prompt, a write still asks,
 * cron declines the write) is the stack's `scripts/test-mcp-read-tools.py`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CALDAV_CHANGE_TOOLS,
  CALDAV_READ_TOOLS,
  calendarMcpEntry,
  macCalendarMcpEntry,
  MCP_READ_TOOLS_OVERLAY,
} from '../calendar/calendarModel';
import { MAC_CHANGE_TOOLS, MAC_READ_TOOLS } from '../calendar/macCalendarTools';
import { probeStack, pythonJsonInHermes, skipNote, type StackTarget } from './stackHarness';

const probe = await probeStack();

interface Probe {
  overlay: boolean;
  gate: boolean;
  valid: boolean[];
  lists: Record<string, string[]> | null;
  error?: string;
}

/** Prints whether the overlay is installed and what its reader makes of each entry on stdin. */
const PROGRAM = (entries: Record<string, unknown>) => `
import json, os, sys
sys.path.insert(0, "/opt/hermes")
entries = json.loads(${JSON.stringify(JSON.stringify(entries))})
out = {"overlay": os.path.exists("/opt/hermes/tools/mcp_read_tools.py"), "gate": False, "valid": [], "lists": None}
try:
    out["gate"] = "# assistant-stack: mcp read tools" in open("/opt/hermes/tools/mcp/policy.py").read()
    from hermes_cli.config import _validate_config_key
    out["valid"] = [bool(_validate_config_key(f"mcp_servers.{name}.read_tools")[0]) for name in entries]
    if out["overlay"]:
        from tools.mcp_read_tools import entry_read_tools
        out["lists"] = {name: sorted(entry_read_tools(entry, None)) for name, entry in entries.items()}
except (Exception, SystemExit) as exc:
    out["error"] = type(exc).__name__
print(json.dumps(out))
`;

describe.skipIf(!probe.ok)(`read_tools on calendar entries${probe.ok ? '' : skipNote(probe)}`, () => {
  const target = (probe.ok ? probe.target : null) as StackTarget;
  const checkoutHasOverlay = probe.ok && fs.existsSync(path.join(target.root, MCP_READ_TOOLS_OVERLAY));
  const entries = {
    'calendar-personal': calendarMcpEntry({
      slug: 'personal',
      url: 'https://caldav.example.com/',
      username: 'sam@example.com',
      access: 'change',
      cronFence: 'fenced',
      readTools: checkoutHasOverlay,
    }),
    'calendar-mac': macCalendarMcpEntry({ mcpPort: 47001, access: 'change', readTools: checkoutHasOverlay }),
  };

  it('finds the overlay in the running Hermes exactly when the checkout has it', async () => {
    const out = await pythonJsonInHermes<Probe>(target, PROGRAM(entries));
    expect(out.error).toBeUndefined();
    // A checkout ahead of its container means the pin moved without a restart: restart the stack.
    expect({ overlay: out.overlay, gate: out.gate }).toEqual({ overlay: checkoutHasOverlay, gate: checkoutHasOverlay });
    // mcp_servers is free-form, so even Hermes without the overlay accepts the key and ignores it.
    expect(out.valid).toEqual([true, true]);
  });

  it.skipIf(!checkoutHasOverlay)('reads the read tools, and no change tool, from the entries Boundary writes', async () => {
    const out = await pythonJsonInHermes<Probe>(target, PROGRAM(entries));
    expect(out.error).toBeUndefined();
    expect(out.lists?.['calendar-personal']).toEqual([...CALDAV_READ_TOOLS].sort());
    expect(out.lists?.['calendar-mac']).toEqual([...MAC_READ_TOOLS].sort());
    for (const tool of CALDAV_CHANGE_TOOLS) expect(out.lists?.['calendar-personal']).not.toContain(tool);
    for (const tool of MAC_CHANGE_TOOLS) expect(out.lists?.['calendar-mac']).not.toContain(tool);
  });

  it.skipIf(checkoutHasOverlay)('writes no read_tools for a stack without the overlay', () => {
    for (const entry of Object.values(entries)) expect(entry).not.toHaveProperty('read_tools');
  });
});
