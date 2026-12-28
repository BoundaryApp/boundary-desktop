import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(join(import.meta.dirname, path), 'utf8');

// What the app's stylesheets do with Button; its own look is tested in packages/ui.
describe('Button in the app', () => {
  it('lets the Inference screen size its danger buttons with its other buttons', () => {
    expect(read('../product/inference/inference.css')).toMatch(
      /\.wb-inf \.wb-btn-danger[,\s][^{]*\{[^}]*width: auto;[^}]*font-size: var\(--size-small\);/,
    );
  });

  it('tokens.css defines --control-height-xs as 24px', () => {
    expect(read('../../../packages/ui/src/styles/tokens.css')).toMatch(/--control-height-xs: 24px;/);
  });
});
