import { existsSync, readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

/** The statement in packages/ui/src/lib/copy-marker.ts, which use-dismiss and ownerDocument import. */
const CODE_MARKER = '@boundaryapp/ui copy';
/** The first line of packages/ui/src/styles.css. */
const STYLE_MARKER = '/* @boundaryapp/ui stylesheet */';

/**
 * Fails a build that holds two copies of @boundaryapp/ui. Two copies each keep their own stack of
 * open sheets, so one Escape can close the wrong one, and the stylesheet loaded last restyles the
 * other copy's components. A package whose screens the app shows lists it as a peer dependency, so both use the app's.
 */
export function oneUiCopy(): Plugin {
  let stylesheets: string[] = [];
  return {
    name: 'one-ui-copy',
    apply: 'build',
    buildStart() {
      stylesheets = [];
    },
    async transform(_source, id) {
      const file = id.split('?')[0];
      if (!file.endsWith('.css') || !existsSync(file)) return null;
      // From disk: Tailwind may have inlined the imports already, and identical rules are merged in
      // the output.
      const visit = async (path: string, above: string[]): Promise<void> => {
        const css = readFileSync(path, 'utf8');
        if (css.includes(STYLE_MARKER)) {
          stylesheets.push(path);
          return;
        }
        for (const [, specifier] of css.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/g)) {
          const target = (await this.resolve(specifier, path))?.id.split('?')[0];
          if (!target?.endsWith('.css') || above.includes(target)) continue;
          await visit(target, [...above, target]);
        }
      };
      await visit(file, [file]);
      return null;
    },
    generateBundle(_options, bundle) {
      const code = Object.values(bundle).reduce(
        (count, output) => count + (output.type === 'chunk' ? output.code.split(CODE_MARKER).length - 1 : 0),
        0,
      );
      const copies = Math.max(code, stylesheets.length);
      if (copies < 2) return;
      this.error(
        `This build has ${copies} copies of @boundaryapp/ui (${code} of its code, ${stylesheets.length} of its stylesheet` +
          `${stylesheets.length > 1 ? `: ${stylesheets.join(', ')}` : ''}). List it as a peer dependency in the package that brings its own, and import styles.css once.`,
      );
    },
  };
}
