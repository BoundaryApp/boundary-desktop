/**
 * One page of @boundaryapp/ui's components, drawn twice by check.mjs: from this repository's
 * source with the app's stylesheet, and from the packed package in another project. `?view=` picks
 * one of VIEWS. It names no Tailwind class of its own, so any it has came from the package.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Callout } from '@boundaryapp/ui/alert';
import { Button } from '@boundaryapp/ui/button';
import { Field } from '@boundaryapp/ui/field';
import { Input } from '@boundaryapp/ui/input';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@boundaryapp/ui/menu';
import { NativeSelect } from '@boundaryapp/ui/native-select';
import { PasswordField } from '@boundaryapp/ui/password-field';
import { SettingsRow, SettingsSection } from '@boundaryapp/ui/settings-section';
import { Sheet } from '@boundaryapp/ui/sheet';
import { Switch } from '@boundaryapp/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@boundaryapp/ui/tabs';

const none = (): void => undefined;

/** check.mjs names these too. */
const VIEWS: Record<string, () => React.ReactNode> = {
  settings: () => (
    <div className="wb-reading">
      <SettingsSection id="accounts" title="Accounts">
        <Callout variant="warn">
          <b>Sign in again.</b> The token expired.
          <div className="wb-callout-actions">
            <Button size="sm">Sign in</Button>
          </div>
        </Callout>
        <SettingsRow label="Example host" hint="Read-only token">
          <Button variant="secondary" size="sm">Edit</Button>
        </SettingsRow>
        <SettingsRow label="Alerts">
          <Switch checked aria-label="Alerts" onChange={none} />
        </SettingsRow>
        <SettingsRow label="Password" stacked>
          <PasswordField aria-label="Password" defaultValue="secret" />
        </SettingsRow>
      </SettingsSection>
      <p>
        Plain elements: <button type="button">button</button> <a href="#x">link</a> <span className="mono">mono</span>
      </p>
      <details>
        <summary>summary</summary>
      </details>
    </div>
  ),
  tabs: () => (
    <Tabs value="one" onValueChange={none}>
      <TabsList aria-label="Views">
        <TabsTrigger value="one">One</TabsTrigger>
        <TabsTrigger value="two" count={3}>Two</TabsTrigger>
      </TabsList>
      <TabsContent value="one">
        <Field label="Name" htmlFor="name" hint="Shown to others">
          <Input id="name" defaultValue="Ada" />
        </Field>
        <NativeSelect aria-label="Region" defaultValue="a">
          <option value="a">Oregon</option>
        </NativeSelect>
      </TabsContent>
    </Tabs>
  ),
  menu: () => (
    <Menu open onOpenChange={none}>
      <MenuTrigger>
        <Button variant="secondary">More</Button>
      </MenuTrigger>
      <MenuContent>
        <MenuItem onSelect={none}>Rename</MenuItem>
        <MenuItem disabled onSelect={none}>Delete</MenuItem>
      </MenuContent>
    </Menu>
  ),
  dialog: () => (
    <Sheet open onClose={none} titleId="t" kicker="New" title="Add account" error="That name is taken." actions={<Button>Save</Button>}>
      <p>Body</p>
    </Sheet>
  ),
  side: () => (
    <Sheet open variant="side" onClose={none} titleId="t" title="Settings">
      <SettingsSection id="s" title="General">
        <SettingsRow label="Name" hint="Ada" />
      </SettingsSection>
    </Sheet>
  ),
};

const params = new URLSearchParams(window.location.search);
document.documentElement.dataset.theme = params.get('theme') ?? 'dark';
const view = VIEWS[params.get('view') ?? 'settings'];
createRoot(document.getElementById('root')!).render(
  <div className="wb-page" style={{ position: 'relative', height: '100vh', padding: 24 }}>
    {view()}
  </div>,
);
