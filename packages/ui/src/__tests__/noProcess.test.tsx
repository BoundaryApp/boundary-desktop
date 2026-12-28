import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { Button } from '../button';
import { Chip } from '../chip';
import { isDevelopment } from '../lib/is-development';

it('renders where process does not exist, as in a page no bundler built', () => {
  vi.stubGlobal('process', undefined);
  try {
    expect(isDevelopment()).toBe(false);
    expect(renderToString(<Chip pressed>All</Chip>)).toContain('All');
    expect(renderToString(<Button>Save</Button>)).toContain('Save');
  } finally {
    vi.unstubAllGlobals();
  }
  expect(isDevelopment()).toBe(true);
});
