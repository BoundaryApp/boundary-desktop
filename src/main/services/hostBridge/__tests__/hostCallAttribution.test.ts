import { describe, expect, it } from 'vitest';
import { HostCallAttribution } from '../hostCallAttribution';

const HOME = '/Users/me';
const args = { command: 'rm notes.txt', cwd: '/Users/me/work' };

describe('HostCallAttribution', () => {
  it('claims the call that matches a tool.start within 10 s, once', () => {
    const a = new HostCallAttribution(HOME);
    a.noteStart('s1', 't1', args, 1_000);
    expect(a.claim(args, 4_000)).toEqual({ sessionId: 's1', turnKey: 't1' });
    expect(a.claim(args, 4_100)).toBeNull();
  });

  it('does not claim after 10 s', () => {
    const a = new HostCallAttribution(HOME);
    a.noteStart('s1', 't1', args, 1_000);
    expect(a.claim(args, 11_001)).toBeNull();
  });

  it('claims the same command twice in one turn, oldest first', () => {
    const a = new HostCallAttribution(HOME);
    a.noteStart('s1', 't1', args, 1_000);
    a.noteStart('s1', 't1', args, 2_000);
    expect(a.claim(args, 3_000)).toEqual({ sessionId: 's1', turnKey: 't1' });
    expect(a.claim(args, 3_100)).toEqual({ sessionId: 's1', turnKey: 't1' });
    expect(a.claim(args, 3_200)).toBeNull();
  });

  it('attributes to neither chat when two chats started the same call', () => {
    const a = new HostCallAttribution(HOME);
    a.noteStart('s1', 't1', args, 1_000);
    a.noteStart('s2', 't9', args, 1_500);
    expect(a.claim(args, 2_000)).toBeNull();
  });

  it('matches a tool.start without cwd to the bridge call run in the home folder', () => {
    const a = new HostCallAttribution(HOME);
    a.noteStart('s1', 't1', { command: 'ls' }, 1_000);
    expect(a.claim({ command: 'ls', cwd: '/Users/me/work' }, 2_000)).toBeNull();
    expect(a.claim({ command: 'ls', cwd: HOME }, 2_000)).toEqual({ sessionId: 's1', turnKey: 't1' });
  });

  it('does not match a different command', () => {
    const a = new HostCallAttribution(HOME);
    a.noteStart('s1', 't1', args, 1_000);
    expect(a.claim({ ...args, command: 'rm other.txt' }, 2_000)).toBeNull();
  });

  it('matches a tool.start whose command and cwd differ only in form from the bridge call', () => {
    const a = new HostCallAttribution(HOME);
    a.noteStart('s1', 't1', { command: '  rm notes.txt\n', cwd: '/Users/me/work/' }, 1_000);
    expect(a.claim({ command: 'rm notes.txt', cwd: '/Users/me/work' }, 2_000)).toEqual({ sessionId: 's1', turnKey: 't1' });
    a.noteStart('s1', 't2', { command: 'rm notes.txt', cwd: '/Users/me/other/../work' }, 3_000);
    expect(a.claim({ command: ' rm notes.txt ', cwd: '/Users/me/work/.' }, 4_000)).toEqual({ sessionId: 's1', turnKey: 't2' });
    a.noteStart('s1', 't3', { command: 'ls' }, 5_000);
    expect(a.claim({ command: 'ls', cwd: '/Users/me/' }, 6_000)).toEqual({ sessionId: 's1', turnKey: 't3' });
  });
});
