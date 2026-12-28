# @boundaryapp/ui

The React components, design tokens and styles of
[Boundary Desktop](https://github.com/BoundaryApp/boundary-desktop), for screens that should look
like it.

It needs React 19 and Tailwind CSS 4 in your project. The components use Tailwind utilities, and
your build generates them.

```css
/* app.css */
@import "tailwindcss";
@import "@boundaryapp/ui/styles.css";
```

```tsx
import '@boundaryapp/ui/fonts.css';
import './app.css';
import { Button } from '@boundaryapp/ui/button';

export const Page = () => (
  <div className="wb-page">
    <Button>Save</Button>
  </div>
);
```

The JavaScript imports no CSS, so tests can import a component without a CSS loader.

## Stylesheets

`styles.css` holds the tokens, the Tailwind theme and every component's rules, in cascade layers. It
tells Tailwind to scan this package, which Tailwind would otherwise skip in `node_modules`.
`fonts.css` loads IBM Plex Sans, Serif and Mono. Without it text uses system fonts.

The palette is dark. Set `<html data-theme="light">` for the light one.

Put `wb-page` on the page's root element. It sets the font, size and colors, and gives plain
buttons, links, inputs and `summary` elements their transition and focus ring. Add `wb-reading` to a
panel that is read rather than worked in, such as settings: text in it is larger.

## Entries

| Entry | Exports |
| --- | --- |
| `alert` | `Callout`, `FormError`, `LoadingBlock`, `RetryCallout`, `alertVariants` |
| `badge` | `Badge`, `Pill`, `badgeVariants` |
| `button` | `Button`, `buttonVariants` |
| `checkbox` | `Checkbox` |
| `chip-group` | `ChipGroup`, `useChipGroup` |
| `chip` | `Chip` |
| `choice-group` | `ChoiceGroup` |
| `choice-row` | `ChoiceRow` |
| `cn` | `cn` |
| `copy-button` | `CopyButton`, `copyOnCmdC` |
| `field` | `Field` |
| `info-tip` | `InfoTip` |
| `inline-confirm` | `InlineConfirm` |
| `input` | `Input` |
| `interrupt-card` | `InterruptCard`, `InterruptConfirm` |
| `label` | `Label` |
| `listbox` | `Listbox`, `ListboxGroup`, `ListboxOption` |
| `menu` | `ItemText`, `Menu`, `MenuTrigger`, `MenuContent`, `MenuItem`, `MenuCheckboxItem`, `MenuRadioGroup`, `MenuRadioItem`, `MenuLabel`, `MenuNote`, `MenuSeparator`, `MenuSub`, `MenuSubTrigger`, `MenuSubContent` |
| `native-select` | `NativeSelect` |
| `ownerDocument` | `OwnerDocumentProvider`, `useOwnerDocument`, `useOwnerWindow`, `isNode`, `isElement`, `useCopyText` |
| `password-field` | `PasswordField` |
| `popover` | `Popover`, `PopoverTrigger`, `PopoverContent` |
| `progress` | `Progress` |
| `radio` | `Radio` |
| `segmented` | `Segmented` |
| `select` | `Select`, `SelectContent`, `SelectItem`, `SelectScrollDownButton`, `SelectScrollUpButton`, `SelectTrigger`, `SelectValue` |
| `settings-section` | `SettingsSection`, `SettingsRow` |
| `sheet` | `Sheet`, `SheetConfirmActions` |
| `step-list` | `StepListRow` |
| `stepper` | `Stepper` |
| `switch` | `Switch` |
| `tabs` | `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` |
| `testing` | `openMenu`, `flushMenu` |
| `textarea` | `Textarea` |
| `use-dismiss` | `EscapeDepthContext`, `LAYER_DEPTH`, `layerTakesEscape`, `useEscapeToClose`, `useDismiss` |
| `use-list-navigation` | `useListNavigation` |
| `use-roving-radio` | `useRovingRadio` |
| `use-sheet-action` | `useSheetAction` |

`testing` needs `@testing-library/react`. `openMenu` opens a `Menu` in a test, because Radix opens it
on pointer-down and not on click.

## Class names

These can be used in your markup and selectors. Any other class, `data-slot` value or selector may
change in any version.

- Page: `wb-page`, `wb-reading`, and `mono` inside `wb-page`
- Callout: `wb-callout`, `wb-callout-actions`
- Sheet: `wb-sheet`, `wb-sheet-backdrop`, `wb-sheet-kicker`, `wb-sheet-actions`, `wb-sheet-error`
- Side sheet: `wb-settings-sheet`, `wb-settings-sheet-scrim`, `wb-settings-sheet-head`, `wb-settings-sheet-title`, `wb-settings-sheet-body`
- Settings rows: `wb-settings-section`, `wb-settings-rows`, `wb-settings-row`, `wb-settings-copy`, `wb-settings-label`, `wb-settings-hint`, `wb-settings-field`
- Fields: `wb-field`, `wb-field-label`, `wb-field-hint`, `wb-fields-inline`
- Others: `wb-copy`, `wb-inline-confirm`, `wb-inline-confirm-actions`, `wb-password-field`

The tokens are the custom properties in [`styles/tokens.css`](https://github.com/BoundaryApp/boundary-desktop/blob/main/packages/ui/src/styles/tokens.css), such as
`--surface-1`, `--text-muted` and `--space-4`.

## One copy on a page

The open sheets are tracked in module state, so that Escape closes the innermost one. Two copies of
this package on one page would each track their own. A package whose screens are shown inside
another app that uses `@boundaryapp/ui` lists it in `peerDependencies`, and doesn't import
`styles.css` itself.

In the boundary-desktop repository the package resolves to its TypeScript source. A Vitest run there
that tests another installed package importing this one needs that package in
`test.server.deps.inline`.

Changes are in the [changelog](CHANGELOG.md).
