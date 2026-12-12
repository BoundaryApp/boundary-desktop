import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HOST_RUN_HERMES_NAME, hostRunKeptLine } from '../../../../shared/hostRunLabel';
import { ToolCard, withToolEvent, type ToolCardState } from '../ToolCards';

vi.mock('../../addons/useSharedServices', () => ({ useSharedServices: () => ({ offered: [] as unknown[] }) }));

const start = {
  requestId: 'r1',
  toolId: 't1',
  name: HOST_RUN_HERMES_NAME,
  status: 'running' as const,
  turn: 2,
  maxTurns: 90,
  args: { command: 'log show --last 10m | grep -i panic', cwd: '/Users/me' },
};

describe('host_run tool rows', () => {
  it('shows Boundary’s label, and the exact command and output when expanded', () => {
    const cards = withToolEvent(withToolEvent([], start), {
      ...start,
      status: 'done',
      args: undefined,
      summary: 'exit 0\npanic(cpu 0 caller…)',
      durationSec: 1.2,
    });
    const card: ToolCardState = { ...cards[0], collapsed: false };
    render(<ToolCard card={card} onToggle={() => undefined} />);
    expect(screen.getByRole('button').textContent).toContain(
      'Read the system log, last 10 minutes, filtered for “panic” · turn 2 of 90'
    );
    expect(screen.queryByText(new RegExp(HOST_RUN_HERMES_NAME))).toBeNull();
    expect(screen.getByText('log show --last 10m | grep -i panic').tagName).toBe('PRE');
    expect(screen.getByText(/panic\(cpu 0/)).toBeTruthy();
  });

  it('marks Kept original only when main says the call kept originals', () => {
    const write = {
      ...start,
      args: { command: 'rm a.txt b.txt' },
      status: 'done' as const,
      result: `exit 0\n${hostRunKeptLine(2)}`,
    };
    const { unmount } = render(<ToolCard card={write} onToggle={() => undefined} />);
    expect(screen.getByRole('button').textContent).toContain('Removed 2 files');
    expect(screen.getByText('Kept original')).toBeTruthy();
    unmount();
    const live = render(<ToolCard card={{ ...write, status: 'running' }} onToggle={() => undefined} />);
    expect(screen.queryByText('Kept original')).toBeNull();
    live.unmount();
    // Commands the labels read as writes, but which kept nothing: a refusal, one run read-only, a
    // glob that matched nothing. And output that prints the line can't fake it.
    for (const [command, result] of [
      ['rm a.txt', "This change can't be undone (a path the agent can't reach), so Boundary didn't run it."],
      ['cd a; touch b', 'exit 1\n--- stderr ---\ntouch: b: Operation not permitted'],
      ['touch {a,b}', 'exit 0'],
      ['rm nothing*', 'exit 1\n--- stderr ---\nrm: nothing*: No such file or directory'],
      ['echo x', `exit 0\n--- stdout ---\n${hostRunKeptLine(1)}`],
    ]) {
      const card = render(<ToolCard card={{ ...write, args: { command }, result }} onToggle={() => undefined} />);
      expect(screen.queryByText('Kept original'), command).toBeNull();
      card.unmount();
    }
  });

  it('keeps the command out of a collapsed row', () => {
    const onToggle = vi.fn();
    render(<ToolCard card={{ ...start, status: 'done', collapsed: true }} onToggle={onToggle} />);
    expect(screen.queryByText('log show --last 10m | grep -i panic')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(onToggle).toHaveBeenCalled();
  });

  it('leaves other tools’ rows as they were', () => {
    render(<ToolCard card={{ ...start, name: 'terminal', status: 'done', collapsed: false }} onToggle={() => undefined} />);
    expect(screen.getByRole('button').textContent).toContain('Ran terminal · turn 2 of 90');
    expect(screen.queryByText('log show --last 10m | grep -i panic')).toBeNull();
  });
});
