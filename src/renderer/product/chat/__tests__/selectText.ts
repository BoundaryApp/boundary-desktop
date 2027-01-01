import { act } from '@testing-library/react';

/** The first text node under `root` that contains `text`. */
function textNode(root: Element, text: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.includes(text)) return node as Text;
  }
  throw new Error(`no text node with ${text}`);
}

/**
 * Selects from `from` to the end of `to`: within one text node when `to` follows `from`
 * there, else into the last message that contains `to`.
 */
export async function select(from: string, to: string) {
  const start = textNode(document.body, from);
  const startText = start.textContent ?? '';
  const sameNode = startText.indexOf(to, startText.indexOf(from)) !== -1;
  const endRoot = [...document.querySelectorAll('.wb-msg')]
    .reverse()
    .find((el) => el.textContent?.includes(to)) as Element;
  const end = sameNode ? start : textNode(endRoot, to);
  const range = document.createRange();
  range.setStart(start, start.textContent!.indexOf(from));
  range.setEnd(end, end.textContent!.indexOf(to) + to.length);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => document.dispatchEvent(new Event('selectionchange')));
}
