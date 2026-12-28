# 0087. The shared UI is a package, @boundaryapp/ui

- Date: 2026-12-27
- Status: Proposed
- Parent: [0018](0018-design-tokens-and-primitives.md)
- Related: [0060](0060-css-cascade-layers.md), [0061](0061-one-button.md), [0071](0071-import-boundaries-between-areas.md)

## Context

The components in `src/renderer/components/ui`, the tokens and about ten groups of `workbench.css` rules are what makes a screen look like Boundary. A project outside this repository that wants the same look could only copy them. Splitting them out also had to deal with styles in the wrong place: `Sheet`, `SettingsSection`, `Callout` and `Field` render classes whose rules sat in `workbench.css` beside the chat screen's, scoped to a `.workbench` root.

A screen written against these components may also be shown inside Boundary Desktop. The open sheets are kept in module state so that Escape closes the innermost one, and the owner document is a React context. Two copies of the components on one page would have two of each.

## Decision

1. `packages/ui` is the workspace package `@boundaryapp/ui`. It holds every module that was in `components/ui`, the tokens, the Tailwind theme, the font faces and the rules for each class its components render. It imports nothing from the app. The old paths are gone, with no re-exports.
2. Each module has its own entry (`@boundaryapp/ui/button`). There is no root entry, because one would load every component in every test. Two more entries are stylesheets, `styles.css` and `fonts.css`. The JavaScript imports no CSS.
3. In this repository the entries point at TypeScript source, so the app, tests and layout checks need no build step. `packages/ui/scripts/build.mjs` writes `dist/`, which has compiled JavaScript, declarations and its own `package.json`. A release packs `dist/`, never `packages/ui`.
4. `.wb-page` marks the root of a page that uses the package and takes the rules `.workbench` had. App roots carry both classes. `.workbench` has no rules of its own; it stays as a hook that tests query.
5. A page has one copy of the package. React, React DOM and Tailwind are peer dependencies. A package whose screens are shown inside Boundary Desktop lists `@boundaryapp/ui` as a peer dependency too. The renderer build dedupes the package, and `build/oneUiCopy.ts` fails the build if two copies of the code or the stylesheet get in.
6. The public interface is what `packages/ui/README.md` lists: entries, their exports and props, token names, and the class names under "Class names". Removing or renaming any of it is a breaking change. `data-slot` values and other selectors are internal. A changed color or size is not breaking, and the changelog lists it.
7. A rule for a class the package renders goes in the package. A rule that restyles one of its classes inside one screen stays with that screen.
8. Versions start at 0.0.1. `packages/ui/package.json` stays `private`, and the build leaves that out of `dist/`, so only `dist/` can be published.

## Consequences

- `src/__tests__/uiPackage.test.ts` fails when a component renders a `wb-` class the package doesn't style, when an app stylesheet has a rule made only of the package's classes, or when the README's lists differ from the package.
- `bun run check:ui-package` packs the package, installs it in a new Vite project, and compares computed styles with this repository's in both themes. It installs from npm, so `bun run check` doesn't run it. Run it before a release.
- Component rules now load before the app's. A comparison of computed styles across the layout harnesses in both themes found one difference: the reaction pills under a Circle message are 4px apart and were 6px. `circles.css` always asked for 4px, and Button's own gap overrode it.
- A change to a component can break projects outside this repository once the package is published, so renames need a version and a changelog entry.
