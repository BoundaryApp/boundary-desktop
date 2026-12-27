import React, { useState } from 'react';
import type { HostAccessLevel } from '../../../shared/types/hostBridge';
import { openSettings } from '../settingsNavigation';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuNote,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '../../components/ui/menu';
import { THIS_HOST, THIS_HOST_TITLE } from '../thisHost';
import { FULL_ACCESS_WAITING, fullAccessWaiting, HOST_ACCESS_LEVELS, useHostAccess } from '../useHostAccess';

/**
 * The composer's access chip while commands on this Mac are on (host access spec, "Settings →
 * Computer access"): **This Mac · Standard**, with a menu holding the level and a way to the
 * settings page. The level is app-wide. The spec's "Turn off for this chat" isn't offered: Hermes
 * lists the bridge's tools for every chat and doesn't tell the bridge which chat a call came from
 * (CR 0054), so Off is the only switch and it covers every chat. The label shows the level in
 * effect and the radio group the level chosen, so Full without Full Disk Access reads Standard.
 */
export const HostAccessChip: React.FC = () => {
  const [view, setView] = useHostAccess();
  const [open, setOpen] = useState(false);

  if (!view?.available || view.level === 'off') return null;
  const levelLabel = HOST_ACCESS_LEVELS.find((entry) => entry.value === view.effective)?.label ?? view.effective;

  const choose = async (level: HostAccessLevel) => {
    try {
      setView(await window.electronAPI.hostBridge.setHostAccess(level));
    } catch {
      // The chip keeps the level main last sent; Settings → Computer access shows the error on retry.
    }
  };

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger>
        <button type="button" className="wb-chip" title={view.unavailableReason ?? undefined}>
          <span className="wb-chip-text">
            {THIS_HOST_TITLE} · {levelLabel}
          </span>
        </button>
      </MenuTrigger>
      <MenuContent aria-label={`Commands on ${THIS_HOST}`} side="top" align="start">
        <MenuLabel>Commands on {THIS_HOST}</MenuLabel>
        <MenuRadioGroup value={view.level} onValueChange={(level) => void choose(level as HostAccessLevel)}>
          {HOST_ACCESS_LEVELS.map((entry) => (
            <MenuRadioItem
              key={entry.value}
              value={entry.value}
              description={entry.value === 'off' ? 'In every chat' : undefined}
            >
              {entry.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {fullAccessWaiting(view) ? <MenuNote>{FULL_ACCESS_WAITING}</MenuNote> : null}
        {view.unavailableReason ? <MenuNote>{view.unavailableReason}</MenuNote> : null}
        <MenuSeparator />
        <MenuItem onSelect={() => openSettings({ tab: 'access' })}>Computer access settings…</MenuItem>
      </MenuContent>
    </Menu>
  );
};
