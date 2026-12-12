import React, { useState } from 'react';
import { Button } from '../../components/ui/button';
import type { AddonListing, TwentyAccess } from '../../../shared/types/addons';
import { hereFacts, SETUP_WAYS, TWENTY_INSTALL_ACCESS_HELP } from './addonCopy';
import { AccessRadios, Facts, SETUP_WAY_TITLE, SetupPath } from './addonFormParts';

/** The two ways to get Twenty: run it here, or connect one that runs elsewhere. */
export const TwentySetupPaths: React.FC<{
  listing: AddonListing;
  canInstall: boolean;
  /** Left out when a hosted workspace is already connected. */
  onConnect?: () => void;
  onInstall(access: TwentyAccess): void;
  /** The Install button's label; "Make room and install" when the engine has to grow first. */
  installLabel?: string;
}> = ({ listing, canInstall, onConnect, onInstall, installLabel = 'Install' }) => {
  const { entry } = listing;
  const [access, setAccess] = useState<TwentyAccess>('write');
  return (
    <div className={onConnect ? 'grid gap-4 md:grid-cols-2' : 'grid gap-4'}>
      <SetupPath title={SETUP_WAY_TITLE.here}>
        <p className="text-xs leading-relaxed text-fg-muted">
          {SETUP_WAYS.twenty.here}
        </p>
        <Facts items={[...hereFacts(entry), `${entry.services.length} containers`]} />
        <AccessRadios name="twenty-install-access" value={access} help={TWENTY_INSTALL_ACCESS_HELP} onChange={setAccess} />
        <div>
          <Button type="button" disabled={!canInstall} onClick={() => onInstall(access)}>
            {installLabel}
          </Button>
        </div>
      </SetupPath>
      {onConnect ? (
        <SetupPath title={SETUP_WAY_TITLE.connect}>
          <p className="text-xs leading-relaxed text-fg-muted">
            {SETUP_WAYS.twenty.connect}
          </p>
          <Facts items={SETUP_WAYS.twenty.connectFacts} />
          <div>
            {/* Same weight as Install: neither way is the default (store decision 14). */}
            <Button type="button" onClick={onConnect}>
              {SETUP_WAYS.twenty.connectLabel}
            </Button>
          </div>
        </SetupPath>
      ) : null}
    </div>
  );
};
