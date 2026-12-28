/** What a line is to the fenced code blocks around it. `info` is the text after an opening run. */
export type FenceLine = { kind: 'text' | 'code' | 'close' } | { kind: 'open'; info: string };

/**
 * Follows fenced code blocks through markdown given one line at a time, in order. A block closes
 * only on a run of its own character, at least as long as the run that opened it, with nothing
 * after it, so a block can show other fences. An unclosed block runs to the end. A line of inline
 * code (```like this```) opens nothing. `maxIndent` is the most whitespace a fence may start
 * after; any amount by default, as in a nested list.
 */
export function createFenceTracker(maxIndent = Infinity): (line: string) => FenceLine {
  let open: string | null = null;
  return (line) => {
    const match = /^(\s*)(`{3,}|~{3,})(.*)$/s.exec(line);
    const [run, rest] = match && match[1].length <= maxIndent ? [match[2], match[3].trim()] : ['', ''];
    if (open !== null) {
      if (run[0] !== open[0] || run.length < open.length || rest) return { kind: 'code' };
      open = null;
      return { kind: 'close' };
    }
    if (!run || (run[0] === '`' && rest.includes('`'))) return { kind: 'text' };
    open = run;
    return { kind: 'open', info: rest };
  };
}
