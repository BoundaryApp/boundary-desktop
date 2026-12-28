import { describe, expect, it } from 'vitest';
import { createFenceTracker } from '../codeFence';

function kinds(markdown: string, maxIndent?: number): string[] {
  const take = createFenceTracker(maxIndent);
  return markdown.split('\n').map((line) => take(line).kind);
}

describe('createFenceTracker', () => {
  it('tells the fences, the code between them and the text around them apart', () => {
    expect(kinds('a\n```ts\nb\n```\nc')).toEqual(['text', 'open', 'code', 'close', 'text']);
    expect(kinds('~~~\nb\n~~~')).toEqual(['open', 'code', 'close']);
  });

  it('closes only on the same character', () => {
    expect(kinds('```\n~~~\n```')).toEqual(['open', 'code', 'close']);
    expect(kinds('~~~\n```\n~~~')).toEqual(['open', 'code', 'close']);
  });

  it('closes only on a run at least as long as the opener', () => {
    expect(kinds('````\n```\n````')).toEqual(['open', 'code', 'close']);
    expect(kinds('```\n`````')).toEqual(['open', 'close']);
  });

  it('closes only on a line with nothing after the run but spaces', () => {
    expect(kinds('```\n```ts\n```  ')).toEqual(['open', 'code', 'close']);
    expect(kinds('```\n```\r')).toEqual(['open', 'close']);
  });

  it('gives the text after the opening run', () => {
    expect(createFenceTracker()('```js title=app.js')).toEqual({ kind: 'open', info: 'js title=app.js' });
    expect(createFenceTracker()('````')).toEqual({ kind: 'open', info: '' });
  });

  it('reads a line of inline code as text, not as an opening fence', () => {
    expect(kinds('```npm test```\na')).toEqual(['text', 'text']);
  });

  it('reads fences at any indent unless given the most it may have', () => {
    expect(kinds('      ```\na\n      ```')).toEqual(['open', 'code', 'close']);
    expect(kinds('    ```\n   ```\n    ```\n   ```', 3)).toEqual(['text', 'open', 'code', 'close']);
  });
});
