import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The desktop panel draws these files in a second window (ADR 0058). There, the page's own
 * `document` and `window` are the hidden app window, and `instanceof Node` fails for the panel's
 * elements, which come from another realm. They use `useOwnerDocument`, `useOwnerWindow`,
 * `isNode` and `isElement` instead.
 */
const DRAWN_IN_THE_PANEL = [
  '../../packages/ui/src/interrupt-card.tsx',
  '../../packages/ui/src/popover.tsx',
  '../../packages/ui/src/use-dismiss.ts',
  '../../packages/ui/src/select.tsx',
  '../../packages/ui/src/info-tip.tsx',
  'product/chat/MessageActions.tsx',
  'product/chat/ThreadMessages.tsx',
  'product/chat/WorkbenchThread.tsx',
  'product/chat/ThreadInterrupts.tsx',
  'product/chat/WritingVoiceChips.tsx',
  'product/chat/useRunQueueControl.ts',
  'product/agentPanel/AgentChatPanel.tsx',
  'product/desktopAgent/DesktopAgentPanel.tsx',
  'product/desktopAgent/CirclesPanelTab.tsx',
  'product/circles/CirclesDock.tsx',
  'product/circles/chat/CircleThread.tsx',
  'product/circles/chat/DirectThread.tsx',
  'product/circles/chat/LinkConfirmSheet.tsx',
  'product/circles/chat/Reactions.tsx',
  'product/circles/chat/threadParts.tsx',
  'product/circles/useCircleViewing.ts',
];

// The clipboard too: the page's navigator refuses to write while the page isn't focused.
const PAGE_GLOBALS =
  /\bnavigator\.clipboard\b|\bdocument\.(querySelector|querySelectorAll|addEventListener|removeEventListener|activeElement|hasFocus|body|getSelection)\b|\bwindow\.(addEventListener|removeEventListener|getSelection)\b|\binstanceof (Node|Element|HTMLElement)\b/;

function codeLines(file: string): { line: number; text: string }[] {
  const source = readFileSync(resolve(__dirname, '../../..', file), 'utf8');
  return source
    .split('\n')
    .map((text, index) => ({ line: index + 1, text }))
    .filter(({ text }) => {
      const trimmed = text.trim();
      return !trimmed.startsWith('*') && !trimmed.startsWith('//') && !trimmed.startsWith('/*');
    });
}

describe('UI the desktop panel draws', () => {
  it.each(DRAWN_IN_THE_PANEL)('%s reads its own document and window', (file) => {
    const offending = codeLines(file)
      .filter(({ text }) => PAGE_GLOBALS.test(text))
      .map(({ line, text }) => `${file}:${line} ${text.trim()}`);
    expect(offending).toEqual([]);
  });

  // Streamdown's link, code and table overlays default to the page's body, in the hidden window.
  it.each(DRAWN_IN_THE_PANEL.filter((file) => /<Streamdown\b/.test(readFileSync(resolve(__dirname, '../../..', file), 'utf8'))))(
    '%s gives Streamdown the document it renders in for its overlays',
    (file) => {
      const source = readFileSync(resolve(__dirname, '../../..', file), 'utf8');
      const tags = source.split('<Streamdown').slice(1).map((rest) => rest.slice(0, rest.indexOf('>')));
      expect(tags.filter((tag) => !/\bportal=/.test(tag))).toEqual([]);
    }
  );
});

/** Every non-test source file under `dir`, relative to `src/`; none when `dir` is absent, as experiments are in a public tree. */
function sourceFiles(dir: string): string[] {
  const src = resolve(__dirname, '../../../..');
  const walk = (at: string): string[] =>
    readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
      const path = join(at, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : walk(path);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [relative(src, path)] : [];
    });
  const root = resolve(src, dir);
  return existsSync(root) ? walk(root) : [];
}

// assistant-ui's Copy button writes through the page's navigator.
const PAGE_CLIPBOARD = /\bnavigator\.clipboard\b|\bActionBarPrimitive\.Copy\b/;

// Any UI can end up in the panel, and a direct write had three different failure styles.
describe('clipboard writes in UI code', () => {
  it('go through useCopyText', () => {
    const src = resolve(__dirname, '../../../..');
    const files = [...sourceFiles('renderer'), ...sourceFiles('../packages/ui/src'), ...sourceFiles('experiments').filter((file) => file.includes('/renderer/'))];
    const offending = files
      .filter((file) => file !== join('..', 'packages', 'ui', 'src', 'ownerDocument.tsx'))
      .flatMap((file) =>
        readFileSync(resolve(src, file), 'utf8')
          .split('\n')
          .map((text, index) => ({ text, line: index + 1 }))
          .filter(({ text }) => PAGE_CLIPBOARD.test(text) && !text.trim().startsWith('*') && !text.trim().startsWith('//'))
          .map(({ line, text }) => `${file}:${line} ${text.trim()}`)
      );
    expect(offending).toEqual([]);
  });
});
