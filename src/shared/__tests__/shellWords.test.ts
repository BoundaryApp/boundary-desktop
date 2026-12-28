import { describe, expect, it } from 'vitest';
import { splitCommandLine, splitWordsLenient } from '../shellWords';

describe('splitCommandLine', () => {
  it('splits commands and stages and pulls out redirects', () => {
    expect(splitCommandLine("echo hi > 'a b.txt' && cat x | tee -a y")).toEqual([
      [
        {
          words: ['echo', 'hi'],
          redirects: [{ op: '>', target: 'a b.txt' }],
        },
      ],
      [
        { words: ['cat', 'x'], redirects: [] },
        { words: ['tee', '-a', 'y'], redirects: [] },
      ],
    ]);
  });

  it('reads descriptor redirects', () => {
    expect(splitCommandLine('ls 2>/dev/null')).toEqual([
      [{ words: ['ls'], redirects: [{ op: '2>', target: '/dev/null' }] }],
    ]);
    expect(splitCommandLine('ls 2>>e.log >>o.log &>all.log < in')).toEqual([
      [
        {
          words: ['ls'],
          redirects: [
            { op: '2>>', target: 'e.log' },
            { op: '>>', target: 'o.log' },
            { op: '&>', target: 'all.log' },
            { op: '<', target: 'in' },
          ],
        },
      ],
    ]);
  });

  it('treats a descriptor copy as no redirect', () => {
    expect(splitCommandLine('ls 2>&1')).toEqual([[{ words: ['ls'], redirects: [] }]]);
  });

  it.each([
    ['$HOME', 'echo $HOME'],
    ['backquote', 'echo `x`'],
    ['command substitution', 'echo $(x)'],
    ['double-quoted expansion', 'echo "$x"'],
    ['process substitution', 'diff <(a) b'],
    ['heredoc', 'cat <<EOF'],
    ['subshell', '(cd x; rm y)'],
    ['brace expansion', 'rm a.{txt,log}'],
    ['background', 'sleep 1 &'],
    ['unclosed quote', "grep 'oops"],
    ['redirect without a target', 'echo hi >'],
    ['comment', 'ls # hi'],
  ])('returns null for %s', (_name, command) => {
    expect(splitCommandLine(command)).toBeNull();
  });

  it('keeps expansion characters inside single quotes', () => {
    expect(splitCommandLine("echo '$x `y` (z)'")).toEqual([[{ words: ['echo', '$x `y` (z)'], redirects: [] }]]);
  });

  it('expands only the variables it is given, unquoted, braced or in double quotes', () => {
    const vars = { TMPDIR: '/t' };
    expect(splitCommandLine('cat "$TMPDIR/a" > ${TMPDIR}/b $TMPDIR', vars)).toEqual([
      [{ words: ['cat', '/t/a', '/t'], redirects: [{ op: '>', target: '/t/b' }] }],
    ]);
    expect(splitCommandLine("echo '$TMPDIR'", vars)).toEqual([[{ words: ['echo', '$TMPDIR'], redirects: [] }]]);
    expect(splitCommandLine('echo "\\$TMPDIR"', vars)).toEqual([[{ words: ['echo', '$TMPDIR'], redirects: [] }]]);
  });

  it.each(['rm $HOME/x', 'rm "$TMPDIRX"', 'rm ${TMPDIR:-/x}', 'rm $1', 'rm $(pwd)'])('still returns null for %s', (command) => {
    expect(splitCommandLine(command, { TMPDIR: '/t' })).toBeNull();
  });

  it('returns no commands for an empty line', () => {
    expect(splitCommandLine('  ')).toEqual([]);
  });
});

describe('splitWordsLenient', () => {
  it('splits commands and stages outside quotes', () => {
    expect(splitWordsLenient(`log show --last 5m | grep -i 'a | b' && echo "x;y"; ls`)).toEqual([
      [
        ['log', 'show', '--last', '5m'],
        ['grep', '-i', 'a | b'],
      ],
      [['echo', 'x;y']],
      [['ls']],
    ]);
  });

  it('keeps an unclosed quote to the end', () => {
    expect(splitWordsLenient(`grep 'oops`)).toEqual([[['grep', 'oops']]]);
  });
});
