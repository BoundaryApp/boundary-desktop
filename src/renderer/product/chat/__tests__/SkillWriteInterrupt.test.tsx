import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StagedSkillWrite } from '../../../../shared/skillWrites';
import { SkillWriteInterrupt } from '../SkillWriteInterrupt';
import { skillWriteResult } from '../useChatInterrupts';

const longBody = Array.from({ length: 400 }, (_, i) => `Step ${i + 1}: do the thing.`).join('\n');
const skillMd = `---\nname: tidy-desk\ndescription: Tidy the desk each Friday\n---\n${longBody}`;

function write(over: Partial<StagedSkillWrite> = {}): StagedSkillWrite {
  return {
    pendingId: 'ab12cd34',
    sessionId: 's-1',
    requestId: 'r-1',
    readWeb: false,
    unreadableOps: 0,
    stagedAt: 1,
    ops: [
      { action: 'create', name: 'tidy-desk', content: skillMd },
      { action: 'write_file', name: 'tidy-desk', filePath: 'references/checklist.md', fileContent: 'Bin\nShelf' },
      { action: 'delete', name: 'old-tidy' },
    ],
    ...over,
  };
}

describe('SkillWriteInterrupt', () => {
  afterEach(() => cleanup());

  it('shows every operation in full', () => {
    const { container } = render(<SkillWriteInterrupt write={write()} queueSize={1} onRespond={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'tidy-desk' })).toBeTruthy();
    expect(screen.getByText('Tidy the desk each Friday')).toBeTruthy();
    const blocks = [...container.querySelectorAll('pre')].map((pre) => pre.textContent);
    expect(blocks).toContain(skillMd);
    expect(blocks).toContain('Bin\nShelf');
    expect(screen.getByText('references/checklist.md')).toBeTruthy();
    expect(screen.getByText(/Deletes the skill old-tidy and its files\./)).toBeTruthy();
  });

  it('shows a patch as replace and with, and a removed file', () => {
    render(
      <SkillWriteInterrupt
        write={write({
          ops: [
            { action: 'patch', name: 'tidy-desk', oldString: 'Friday', newString: 'Monday' },
            { action: 'remove_file', name: 'tidy-desk', filePath: 'references/old.md' },
          ],
        })}
        queueSize={1}
        onRespond={vi.fn()}
      />
    );
    expect(screen.getByRole('heading', { name: 'Change skill tidy-desk' })).toBeTruthy();
    expect(screen.getByText('Friday')).toBeTruthy();
    expect(screen.getByText('Monday')).toBeTruthy();
    expect(screen.getByText(/Removes references\/old\.md/)).toBeTruthy();
  });

  it('warns only when the turn read the web', () => {
    render(<SkillWriteInterrupt write={write()} queueSize={1} onRespond={vi.fn()} />);
    expect(screen.queryByText(/This turn read a web page/)).toBeNull();
    cleanup();
    render(<SkillWriteInterrupt write={write({ readWeb: true })} queueSize={1} onRespond={vi.fn()} />);
    expect(screen.getByText(/This turn read a web page\. Text from it could have shaped this skill/)).toBeTruthy();
  });

  it('saves on Save and discards on Escape, never on Enter', () => {
    const onRespond = vi.fn();
    render(<SkillWriteInterrupt write={write()} queueSize={1} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onRespond).toHaveBeenLastCalledWith('approve');
    const card = screen.getByRole('alertdialog');
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onRespond).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(card, { key: 'Escape' });
    expect(onRespond).toHaveBeenLastCalledWith('reject');
    fireEvent.click(screen.getByRole('button', { name: 'Don’t save' }));
    expect(onRespond).toHaveBeenLastCalledWith('reject');
  });

  it('shows a failure and keeps both buttons', () => {
    render(<SkillWriteInterrupt write={write()} queueSize={1} error="name exists" onRespond={vi.fn()} />);
    expect(screen.getByRole('alert').textContent).toBe('name exists');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('offers only Don’t save when some of the write can’t be shown', () => {
    render(<SkillWriteInterrupt write={write({ unreadableOps: 2 })} queueSize={1} onRespond={vi.fn()} />);
    expect(screen.getByText(/2 changes in this write can’t be shown here, so it can’t be saved/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Don’t save' }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();
    render(<SkillWriteInterrupt write={write({ ops: [] })} queueSize={1} onRespond={vi.fn()} />);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a recovered write as Hermes describes it, and can save it', () => {
    const diff = '## op 1/1: create \'notes\'\n\n---\nname: notes\n---\nBody';
    const onRespond = vi.fn();
    const { container } = render(
      <SkillWriteInterrupt
        write={write({
          ops: [],
          recovered: { summary: "batch(1 ops: create) on notes", diff, background: false },
        })}
        queueSize={1}
        onRespond={onRespond}
      />
    );
    expect(screen.getByRole('heading', { name: 'notes' })).toBeTruthy();
    expect(screen.getByText('batch(1 ops: create) on notes')).toBeTruthy();
    expect([...container.querySelectorAll('pre')].map((pre) => pre.textContent)).toEqual([diff]);
    expect(screen.getByText(/Boundary didn’t see the turn that staged this write/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onRespond).toHaveBeenCalledWith('approve');
  });

  it('says when Hermes’s background review staged a write', () => {
    render(
      <SkillWriteInterrupt
        write={write({ ops: [], recovered: { summary: "delete skill 'old'", diff: "delete skill 'old'", background: true } })}
        queueSize={1}
        onRespond={vi.fn()}
      />
    );
    expect(screen.getByText(/background review staged this write/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Change skill old' })).toBeTruthy();
  });

  it('turns both buttons off while sending', () => {
    render(<SkillWriteInterrupt write={write()} queueSize={1} busy onRespond={vi.fn()} />);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Don’t save' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('skillWriteResult', () => {
  it('keeps the card only for a failure', () => {
    expect(skillWriteResult('saved')).toEqual({ outcome: 'saved', settled: true });
    expect(skillWriteResult('gone')).toEqual({ outcome: 'gone', settled: true });
    expect(skillWriteResult({ failed: 'name exists' })).toEqual({
      outcome: { failed: 'name exists' },
      settled: false,
      error: 'name exists',
    });
  });
});
