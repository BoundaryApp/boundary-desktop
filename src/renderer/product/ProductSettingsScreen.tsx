import React from 'react';
import { Button } from '@boundaryapp/ui/button';
import { SettingsSearch } from './SettingsSearch';
import { SettingsSections } from './SettingsSections';

interface ProductSettingsScreenProps {
  onBack: () => void;
  /** A panel is open in a sheet over the page. */
  panelOpen?: boolean;
}

/** Settings, on one page (settings spec, Phase 4). Its panels open in the sheet other screens open them in. */
export const ProductSettingsScreen: React.FC<ProductSettingsScreenProps> = ({ onBack, panelOpen = false }) => (
  <section className="wb-inference wb-reading" aria-label="Settings">
    <Button variant="secondary" type="button" onClick={onBack}>
      Back to chat
    </Button>
    <h1>Settings</h1>
    <SettingsSearch>
      <SettingsSections panelOpen={panelOpen} />
    </SettingsSearch>
  </section>
);
