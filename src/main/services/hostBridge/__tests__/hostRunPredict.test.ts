import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { predictWrites, type PredictFs, type Prediction, type PredictedWrite } from '../hostRunPredict';

type Entry = 'file' | 'dir' | { link: string };

/** A map of absolute path to entry; `realpath` resolves links, `glob` matches one folder level. */
function fakeFs(entries: Record<string, Entry>): PredictFs {
  const real = (p: string, depth = 0): string => {
    if (depth > 8) throw new Error('ELOOP');
    const parts = path.resolve(p).split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
      cur = `${cur}/${part}`;
      const entry = entries[cur];
      if (entry === undefined) throw new Error(`ENOENT ${cur}`);
      if (typeof entry === 'object') {
        const rest = parts.slice(cur.split('/').filter(Boolean).length).join('/');
        return real(path.join(entry.link, rest), depth + 1);
      }
    }
    return cur || '/';
  };
  return {
    realpath: async (p) => (p === '/' ? '/' : real(p)),
    exists: async (p) => {
      try {
        real(p);
        return true;
      } catch {
        return false;
      }
    },
    isDir: async (p) => {
      try {
        return entries[real(p)] === 'dir';
      } catch {
        return false;
      }
    },
    glob: async (pattern, cwd) => {
      const abs = path.resolve(cwd, pattern);
      const dir = path.dirname(abs);
      const re = new RegExp(
        `^${path
          .basename(abs)
          .replace(/[.+^${}()|\\]/g, '\\$&')
          .replace(/\*/g, '[^/]*')
          .replace(/\?/g, '[^/]')}$`,
      );
      return Object.keys(entries)
        .filter((entry) => path.dirname(entry) === dir && re.test(path.basename(entry)))
        .sort();
    },
  };
}

const BASE: Record<string, Entry> = {
  '/u': 'dir',
  '/u/w': 'dir',
  '/u/t': 'dir',
  '/u/t/target': 'file',
  '/u/w/link': { link: '/u/t/target' },
  '/u/w/a.txt': 'file',
  '/u/w/dir': 'dir',
  '/u/w/src': 'dir',
  '/u/w/src/x.txt': 'file',
  '/u/w/build': 'dir',
  '/u/w/build/o.bin': 'file',
  '/u/w/x': 'dir',
  '/u/w/1.log': 'file',
  '/u/w/2.log': 'file',
  '/u/w/-e': 'file',
  '/u/w/a b.txt': 'file',
  "/u/w/c'd.txt": 'file',
  '/u/w/in.txt': 'file',
};

const DENY = ['/u/.ssh', '/u/.aws'];

async function predict(command: string, extra: Record<string, Entry> = {}, gone: string[] = []): Promise<Prediction> {
  const entries = { ...BASE, ...extra };
  for (const key of gone) delete entries[key];
  return predictWrites(command, {
    cwd: '/u/w',
    home: '/u',
    denyPaths: DENY,
    fs: fakeFs(entries),
  });
}

const change = (...writes: PredictedWrite[]): Prediction => ({
  kind: 'change',
  writes,
});
const w = (p: string, op: PredictedWrite['op'], tempPattern?: string): PredictedWrite =>
  tempPattern === undefined ? { path: p, op } : { path: p, op, tempPattern };
const lasting = (reason: string): Prediction => ({ kind: 'lasting', reason }) as Prediction;

describe('predictWrites', () => {
  it('treats a search as a read', async () => {
    expect(await predict('grep -r foo .')).toEqual({ kind: 'read' });
  });

  it.each(['echo x > /dev/zero', 'echo x > /dev/fd/3', 'cp a /dev/null', 'echo x | tee /dev/stdout'])(
    'ignores a device target: %s',
    async (command) => {
      expect((await predict(command)).kind).toBe('read');
    }
  );

  it('ignores a redirect to /dev/null', async () => {
    expect(await predict('ls 2>/dev/null')).toEqual({ kind: 'read' });
  });

  it('predicts a redirect over an existing file as modify', async () => {
    expect(await predict('echo x > a.txt')).toEqual(change(w('/u/w/a.txt', 'modify')));
  });

  it('predicts an append to an absent file as create', async () => {
    expect(await predict('echo x >> new.txt')).toEqual(change(w('/u/w/new.txt', 'create')));
  });

  it('predicts cp to a file name by whether it exists', async () => {
    expect(await predict('cp a.txt b.txt')).toEqual(change(w('/u/w/b.txt', 'create')));
    expect(await predict('cp a.txt in.txt')).toEqual(change(w('/u/w/in.txt', 'modify')));
  });

  it('predicts cp into a folder', async () => {
    expect(await predict('cp a.txt dir/')).toEqual(change(w('/u/w/dir/a.txt', 'create')));
  });

  it('predicts cp -R to an absent destination as create-dir', async () => {
    expect(await predict('cp -R src dst')).toEqual(change(w('/u/w/dst', 'create-dir')));
  });

  it('predicts cp -R into a folder as create-dir of the copy', async () => {
    expect(await predict('cp -R src dir')).toEqual(change(w('/u/w/dir/src', 'create-dir')));
  });

  it('predicts cp -R over an existing copy as delete-tree', async () => {
    expect(await predict('cp -R src dir', { '/u/w/dir/src': 'dir' })).toEqual(change(w('/u/w/dir/src', 'delete-tree')));
  });

  it('predicts mv as a delete and a create', async () => {
    expect(await predict('mv a.txt b.txt')).toEqual(change(w('/u/w/a.txt', 'delete'), w('/u/w/b.txt', 'create')));
  });

  it('predicts mv over an existing file as modify', async () => {
    expect(await predict('mv a.txt in.txt')).toEqual(change(w('/u/w/a.txt', 'delete'), w('/u/w/in.txt', 'modify')));
  });

  it('predicts rm as a delete per file', async () => {
    expect(await predict('rm a.txt in.txt')).toEqual(change(w('/u/w/a.txt', 'delete'), w('/u/w/in.txt', 'delete')));
  });

  it('predicts rm -rf as delete-tree', async () => {
    expect(await predict('rm -rf build')).toEqual(change(w('/u/w/build', 'delete-tree')));
  });

  it('expands a glob for rm', async () => {
    expect(await predict('rm *.log')).toEqual(change(w('/u/w/1.log', 'delete'), w('/u/w/2.log', 'delete')));
  });

  it('treats a glob with no match as a read', async () => {
    expect(await predict('rm *.nothing')).toEqual({ kind: 'read' });
  });

  it('predicts touch as modify or create', async () => {
    expect(await predict('touch a.txt')).toEqual(change(w('/u/w/a.txt', 'modify')));
    expect(await predict('touch fresh.txt')).toEqual(change(w('/u/w/fresh.txt', 'create')));
  });

  it('predicts mkdir -p as one create-dir per missing level', async () => {
    expect(await predict('mkdir -p x/y/z')).toEqual(change(w('/u/w/x/y', 'create-dir'), w('/u/w/x/y/z', 'create-dir')));
  });

  it('predicts rmdir as delete', async () => {
    expect(await predict('rmdir x')).toEqual(change(w('/u/w/x', 'delete')));
  });

  it('predicts chmod as modify', async () => {
    expect(await predict('chmod 600 a.txt')).toEqual(change(w('/u/w/a.txt', 'modify')));
    expect(await predict('chmod -x a.txt')).toEqual(change(w('/u/w/a.txt', 'modify')));
  });

  it('predicts sed -i with the BSD temp name pattern', async () => {
    expect(await predict("sed -i '' s/a/b/ a.txt")).toEqual(
      change(w('/u/w/a.txt', 'modify', '^/u/w/\\.![0-9]+!a\\.txt$')),
    );
  });

  it('predicts the backup file of sed -i.bak', async () => {
    expect(await predict('sed -i.bak s/a/b/ a.txt')).toEqual(
      change(w('/u/w/a.txt', 'modify', '^/u/w/\\.![0-9]+!a\\.txt$'), w('/u/w/a.txt.bak', 'create')),
    );
  });

  it('escapes regex characters in the sed temp name', async () => {
    const out = await predict("sed -i '' s/a/b/ 'a b.txt'");
    expect(out).toEqual(change(w('/u/w/a b.txt', 'modify', '^/u/w/\\.![0-9]+!a b\\.txt$')));
  });

  it('treats sed -i with an unclear suffix as unreadable', async () => {
    expect(await predict('sed -i s/a/b/ a.txt')).toEqual(lasting('unreadable'));
  });

  it('predicts tee by whether the file exists', async () => {
    expect(await predict('tee out.txt < in.txt')).toEqual(change(w('/u/w/out.txt', 'create')));
    expect(await predict('tee -a a.txt')).toEqual(change(w('/u/w/a.txt', 'modify')));
  });

  it('predicts ln -s as create of the link, marked as a link', async () => {
    expect(await predict('ln -s a.txt b')).toEqual(change({ ...w('/u/w/b', 'create'), link: 'symbolic' }));
    expect(await predict('ln a.txt b')).toEqual(change({ ...w('/u/w/b', 'create'), link: 'hard' }));
  });

  it('treats cd before a write as unreadable', async () => {
    expect(await predict('cd x && rm y')).toEqual(lasting('unreadable'));
  });

  it('allows cd before a read', async () => {
    expect(await predict('cd x && ls')).toEqual({ kind: 'read' });
  });

  it.each(['sudo rm x', 'su -c ls'])('refuses %s as another user', async (command) => {
    expect(await predict(command)).toEqual(lasting('other-user'));
  });

  it('refuses a shell start-up file', async () => {
    expect(await predict('echo x >> ~/.zshrc', { '/u/.zshrc': 'file' })).toEqual(lasting('startup-item'));
  });

  it('refuses a launch agent', async () => {
    expect(
      await predict('cp p.plist ~/Library/LaunchAgents/', {
        '/u/Library': 'dir',
        '/u/Library/LaunchAgents': 'dir',
        '/u/w/p.plist': 'file',
      }),
    ).toEqual(lasting('startup-item'));
  });

  it('refuses a path in the deny lists', async () => {
    expect(
      await predict('rm ~/.ssh/id_ed25519', {
        '/u/.ssh': 'dir',
        '/u/.ssh/id_ed25519': 'file',
      }),
    ).toEqual(lasting('denied-path'));
  });

  it('refuses deleting a folder that holds a denied path', async () => {
    expect(await predict('rm -rf ~', {})).toEqual(lasting('denied-path'));
  });

  it.each([
    'dd of=x',
    'rsync a b',
    'git checkout .',
    'npm install',
    'python x.py',
    'find . -delete',
    'find . -exec rm {} \\;',
  ])('treats %s as unreadable', async (command) => {
    expect(await predict(command)).toEqual(lasting('unreadable'));
  });

  it('treats read-only subcommands of known writers as reads', async () => {
    expect(await predict('git log --oneline')).toEqual({ kind: 'read' });
    expect(await predict('defaults read com.apple.dock')).toEqual({
      kind: 'read',
    });
    expect(await predict('find . -name x')).toEqual({ kind: 'read' });
  });

  it('treats syntax it will not read as unreadable', async () => {
    expect(await predict('rm $HOME/x')).toEqual(lasting('unreadable'));
  });

  it('reads $TMPDIR and drops writes to it, since every call may write there', async () => {
    expect(await predict('sed s/a/b/ a.txt > "$TMPDIR/a" && cat "$TMPDIR/a" > a.txt')).toEqual(change(w('/u/w/a.txt', 'modify')));
    expect(await predict('mkdir -p $TMPDIR/d && rm -rf "${TMPDIR}/d"')).toEqual({ kind: 'read' });
  });

  it('treats $TMPDIR/.. as unreadable', async () => {
    expect(await predict('echo x > "$TMPDIR/../a.txt"')).toEqual(lasting('unreadable'));
  });

  it('keeps spaces, quotes and a leading dash in names', async () => {
    expect(await predict(`rm 'a b.txt' "c'd.txt" -- -e`)).toEqual(
      change(w('/u/w/a b.txt', 'delete'), w("/u/w/c'd.txt", 'delete'), w('/u/w/-e', 'delete')),
    );
  });

  it('predicts rm of a link as deleting the link itself', async () => {
    expect(await predict('rm link')).toEqual(change(w('/u/w/link', 'delete')));
  });

  it('predicts a redirect to a link as modifying its target', async () => {
    expect(await predict('echo x > link')).toEqual(change(w('/u/t/target', 'modify')));
  });

  it('uses the real path of a linked parent folder', async () => {
    expect(await predict('rm sub/target', { '/u/w/sub': { link: '/u/t' } })).toEqual(
      change(w('/u/t/target', 'delete')),
    );
  });

  it('expands a leading tilde', async () => {
    expect(await predict('touch ~/n.txt')).toEqual(change(w('/u/n.txt', 'create')));
  });

  it.each([
    ['upper-case name', 'echo x > ~/.ZSHRC'],
    ['folder in other case', 'touch ~/.config/FISH/x'],
    ['absent launch agents folder in other case', 'cp p.plist ~/Library/launchagents/'],
    ['.zshenv', 'echo x >> ~/.zshenv'],
    ['.zlogin', 'echo x >> ~/.zlogin'],
    ['.zlogout', 'echo x >> ~/.zlogout'],
    ['.bash_login', 'echo x >> ~/.bash_login'],
    ['.bash_logout', 'echo x >> ~/.bash_logout'],
    ['environment.d', 'touch ~/.config/environment.d/a.conf'],
  ])('refuses a start-up item: %s', async (_name, command) => {
    expect(await predict(command, { '/u/w/p.plist': 'file', '/u/Library': 'dir' })).toEqual(lasting('startup-item'));
  });

  it('matches denied paths without case', async () => {
    expect(await predict('touch ~/.AWS/credentials')).toEqual(lasting('denied-path'));
  });

  it.each([["rm -rf ''"], ["touch ''"], ["echo x > ''"], ['rm -r .'], ['rm -r ..'], ['rm -rf ./'], ['touch ../.']])(
    'treats an operand naming the whole folder as unreadable: %s',
    async (command) => {
      expect(await predict(command)).toEqual(lasting('unreadable'));
    },
  );

  it('still allows . as a destination', async () => {
    expect(await predict('cp in.txt .')).toEqual(change(w('/u/w/in.txt', 'modify')));
  });

  it.each([
    'time -p rm a.txt',
    'command -p rm a.txt',
    '! rm a.txt',
    'then rm a.txt',
    'do rm a.txt',
    '. a.sh',
    'builtin rm a.txt',
    'command rm a.txt',
  ])('treats %s as unreadable', async (command) => {
    expect(await predict(command)).toEqual(lasting('unreadable'));
  });

  it('still strips a bare time', async () => {
    expect(await predict('time rm a.txt')).toEqual(change(w('/u/w/a.txt', 'delete')));
  });

  it('checks the trailing slash of the word a glob match came from', async () => {
    const extra: Record<string, Entry> = { '/u/w/d1': 'dir', '/u/w/d2': 'dir', '/u/w/e1': 'dir', '/u/w/out': 'dir' };
    expect(await predict('cp -R d* e1/ out', extra)).toEqual(lasting('unreadable'));
    expect(await predict('cp -R d* e1 out', extra)).toEqual(
      change(
        w('/u/w/out/d1', 'create-dir'),
        w('/u/w/out/d2', 'create-dir'),
        w('/u/w/out/dir', 'create-dir'),
        w('/u/w/out/e1', 'create-dir'),
      ),
    );
  });
});
