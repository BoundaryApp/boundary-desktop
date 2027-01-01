import { isElement } from '@boundaryapp/ui/ownerDocument';

/** What separates text on either side of an element or a `<br>`, weakest first. */
const BREAKS = ['', '\t', '\n', '\n\n'];

const BLOCKS =
  'p, h1, h2, h3, h4, h5, h6, ul, ol, li, dl, dt, dd, blockquote, pre, hr, div, section, details, summary, table, thead, tbody, tfoot, tr';

/** The break around `element`: a blank line for a block, as in markdown, and none for inline ones. */
function breakAround(element: Element): number {
  if (element.matches(BLOCKS)) return 3;
  // A code block draws each line as a span, with no line break in its text.
  if (element.matches('br, pre code > span')) return 2;
  return element.matches('td, th') ? 1 : 0;
}

/**
 * The text of `range` inside `root`, with the breaks its blocks show on screen. `Range.toString()`
 * joins paragraphs, list items and cells with nothing between them.
 */
export function selectedText(range: Range, root: Element): string {
  let out = '';
  let pending = 0;
  const separate = (strength: number) => {
    pending = Math.max(pending, strength);
  };
  const add = (text: string, inCode: boolean) => {
    // Space beside a break is the source's layout, except a code line's indent.
    const next = pending && !inCode ? text.trimStart() : text;
    if (!next) return;
    out = pending && out ? out.trimEnd() + BREAKS[pending] + next : out + next;
    pending = 0;
  };
  const visit = (node: Node, inCode: boolean) => {
    if (!range.intersectsNode(node)) return;
    if (node.nodeType === node.TEXT_NODE) {
      const text = node.textContent ?? '';
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : text.length;
      add(text.slice(start, end), inCode);
      return;
    }
    if (!isElement(node)) return;
    const around = breakAround(node);
    separate(around);
    node.childNodes.forEach((child) => visit(child, inCode || node.matches('pre')));
    separate(around);
  };
  visit(root, false);
  return out.trim();
}
