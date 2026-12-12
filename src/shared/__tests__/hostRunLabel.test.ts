import { describe, expect, it } from 'vitest';
import {
  HOST_RUN_HERMES_NAME,
  hostRunCommandOf,
  hostRunKeptLine,
  hostRunKeptOriginals,
  hostRunLabel,
  splitCommandLine,
} from '../hostRunLabel';

describe('hostRunCommandOf', () => {
  it('reads the command of a direct call', () => {
    expect(hostRunCommandOf(HOST_RUN_HERMES_NAME, { command: 'df -h', cwd: '/Users/me' })).toBe('df -h');
  });

  it('reads the command of a call wrapped in tool_call by tool search', () => {
    const args = { calls: [{ name: HOST_RUN_HERMES_NAME, arguments: { command: 'uptime' } }] };
    expect(hostRunCommandOf('tool_call', args)).toBe('uptime');
  });

  it('ignores other tools, batches, and calls without a command', () => {
    expect(hostRunCommandOf('terminal', { command: 'ls' })).toBeNull();
    expect(hostRunCommandOf(HOST_RUN_HERMES_NAME, undefined)).toBeNull();
    expect(hostRunCommandOf(HOST_RUN_HERMES_NAME, { command: 5 })).toBeNull();
    const two = { name: HOST_RUN_HERMES_NAME, arguments: { command: 'ls' } };
    expect(hostRunCommandOf('tool_call', { calls: [two, two] })).toBeNull();
    expect(hostRunCommandOf('tool_call', { calls: [{ name: 'mcp__other__host_run', arguments: { command: 'ls' } }] })).toBeNull();
  });
});

describe('splitCommandLine', () => {
  it('splits commands and stages outside quotes', () => {
    expect(splitCommandLine(`log show --last 5m | grep -i 'a | b' && echo "x;y"; ls`)).toEqual([
      [
        ['log', 'show', '--last', '5m'],
        ['grep', '-i', 'a | b'],
      ],
      [['echo', 'x;y']],
      [['ls']],
    ]);
  });

  it('keeps an unclosed quote to the end', () => {
    expect(splitCommandLine(`grep 'oops`)).toEqual([[['grep', 'oops']]]);
  });
});

describe('hostRunLabel', () => {
  it.each([
    ['log show --last 10m', 'Read the system log, last 10 minutes'],
    ['log show --last 1h --predicate \'eventMessage contains "panic"\'', 'Read the system log, last hour'],
    ['log show --last 2d | grep -i shutdown', 'Read the system log, last 2 days, filtered for “shutdown”'],
    ['ps aux | sort -rk 3 | head', 'Listed running processes'],
    ['top -l 1 -n 10', 'Listed running processes'],
    ['pmset -g log | tail -50', 'Read power settings and history'],
    ['df -h', 'Checked free disk space'],
    ['du -sh /Users/me/Downloads/*', 'Measured folder sizes in ~/Downloads/*'],
    ['ls -la', 'Listed the current folder'],
    ['ls -la /Volumes/home', 'Listed /Volumes/home'],
    ['cat ~/.zshrc', 'Read ~/.zshrc'],
    ['tail -n 100 /var/log/system.log', 'Read /var/log/system.log'],
    ['find ~/Documents -name "*Jane Doe*" -mtime -30', 'Searched for files named *Jane Doe* changed recently in ~/Documents'],
    ['find . -iname "*.pdf"', 'Searched for files named *.pdf'],
    ['grep -rn "TODO" src', 'Searched text for “TODO”'],
    ['rg -e panic', 'Searched text for “panic”'],
    ['defaults read com.apple.dock', 'Read settings for com.apple.dock'],
    ['smbutil statshares -a', 'Checked network shares'],
    ['sw_vers && uptime', 'Read the macOS version, and 1 more command'],
    ['LC_ALL=C time df -h', 'Checked free disk space'],
  ])('%s', (command, label) => {
    expect(hostRunLabel(command)).toBe(label);
  });

  it('names the programs of a command it has no words for', () => {
    expect(hostRunLabel('python3 -c "print(1)"')).toBe('Ran python3 on this Mac');
    expect(hostRunLabel('/opt/homebrew/bin/jq . a.json | wc -l')).toBe('Ran jq and wc on this Mac');
    expect(hostRunLabel('a | b; c | d')).toBe('Ran a, b, c and 1 more on this Mac');
  });

  it('shortens long paths and patterns', () => {
    const label = hostRunLabel(`cat /Users/me/${'x'.repeat(80)}.txt`);
    expect(label.length).toBeLessThan(60);
    expect(label.endsWith('…')).toBe(true);
    expect(label.startsWith('Read ~/xxx')).toBe(true);
  });

  it('has a label for an empty command', () => {
    expect(hostRunLabel('   ')).toBe('Ran a command on this Mac');
  });
});

describe('change labels', () => {
  it('names edits, removals, moves and creations from the parsed command', () => {
    expect(hostRunLabel("sed -i '' s/a/b/ ~/notes.txt")).toBe('Edited ~/notes.txt');
    expect(hostRunLabel('rm a.txt b.txt')).toBe('Removed 2 files');
    expect(hostRunLabel('rm a.txt')).toBe('Removed a.txt');
    expect(hostRunLabel('mv a b')).toBe('Moved a to b');
    expect(hostRunLabel('touch new.txt')).toBe('Created new.txt');
    expect(hostRunLabel('echo hi >> log.txt')).toBe('Edited log.txt');
    expect(hostRunLabel('echo hi > out.txt')).toBe('Wrote out.txt');
  });

  it('leaves sed without -i and discarded output as before', () => {
    expect(hostRunLabel('sed s/a/b/ f.txt')).toBe('Ran sed on this Mac');
    expect(hostRunLabel('df > /dev/null')).toBe('Checked free disk space');
  });
});

describe('hostRunKeptOriginals', () => {
  it('reads the kept line only as the second line of a result', () => {
    expect(hostRunKeptOriginals(`exit 0\n${hostRunKeptLine(2)}\n--- stdout ---\nok`)).toBe(true);
    expect(hostRunKeptOriginals(`exit 1\n${hostRunKeptLine(1)}`)).toBe(true);
    expect(hostRunKeptLine(1)).toBe('Kept originals: 1 file. The user can undo this change.');
    expect(hostRunKeptOriginals('exit 0')).toBe(false);
    expect(hostRunKeptOriginals(`exit 0\n--- stdout ---\n${hostRunKeptLine(1)}`)).toBe(false);
    expect(hostRunKeptOriginals(`exit 0\n--- stdout ---\nx\n${hostRunKeptLine(1)}`)).toBe(false);
  });
});

describe('change labels, edge cases', () => {
  it('labels a read program that writes through a redirect by the redirect', () => {
    expect(hostRunLabel('ls > out.txt')).toBe('Wrote out.txt');
    expect(hostRunLabel('cat a >> b')).toBe('Edited b');
    expect(hostRunLabel('echo hi >| out.txt')).toBe('Wrote out.txt');
    expect(hostRunLabel('ls 2> err.txt')).toBe('Wrote err.txt');
  });

  it('does not read a quoted > as a redirect', () => {
    expect(hostRunLabel('echo ">foo"')).toBe('Ran echo on this Mac');
  });

  it('drops the values of -e, -f, -t, -r and -d', () => {
    expect(hostRunLabel("sed -i -e 's/a/b/' f.txt")).toBe('Edited f.txt');
    expect(hostRunLabel('sed -i -f script.sed f.txt')).toBe('Edited f.txt');
    expect(hostRunLabel('touch -t 202601010000 f.txt')).toBe('Created f.txt');
    expect(hostRunLabel('touch -r ref.txt f.txt')).toBe('Created f.txt');
    expect(hostRunLabel('touch -d yesterday f.txt')).toBe('Created f.txt');
  });

  it('labels chmod with a symbolic mode that starts with a dash', () => {
    expect(hostRunLabel('chmod -x f.txt')).toBe('Changed permissions of f.txt');
    expect(hostRunLabel('chmod -R 755 d')).toBe('Changed permissions of d');
  });

  it('labels rmdir', () => {
    expect(hostRunLabel('rmdir old')).toBe('Removed old');
  });

  it('puts whitespace and newlines in names on one line', () => {
    expect(hostRunLabel("rm 'a\nb.txt'")).toBe('Removed a b.txt');
  });
});

describe('hostRunLabel on Linux', () => {
  it('names the computer rather than the Mac', () => {
    expect(hostRunLabel('python3 -c "print(1)"', 'this computer')).toBe('Ran python3 on this computer');
    expect(hostRunLabel('   ', 'this computer')).toBe('Ran a command on this computer');
    expect(hostRunLabel('uname -a', 'this computer')).toBe('Read the system version');
    expect(hostRunLabel('uptime', 'this computer')).toBe('Checked how long the computer has been on');
    expect(hostRunLabel('uname -a')).toBe('Read the macOS version');
  });
});
