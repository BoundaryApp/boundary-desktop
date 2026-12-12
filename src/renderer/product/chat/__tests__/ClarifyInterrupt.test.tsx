import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HermesChatClarifyRequestEvent } from '../../../../shared/types/hermesChat';
import { ClarifyInterrupt } from '../ClarifyInterrupt';

const email = {
  qid: 'q0',
  question: 'Which email should the account use?',
  choices: ['me@example.com', 'work@example.com'],
  recommended: 'me@example.com',
  multiSelect: false,
};
const plans = {
  qid: 'q1',
  question: 'Which plans?',
  choices: ['Free', 'Pro', 'Team'],
  multiSelect: true,
};
const notes = { qid: 'q2', question: 'Anything else?', choices: [] as string[], multiSelect: false };

function event(overrides: Partial<HermesChatClarifyRequestEvent> = {}): HermesChatClarifyRequestEvent {
  return { rpcRequestId: 'srq-1', sessionId: 's1', questions: [email], ...overrides };
}

function send(name: RegExp = /Send/) {
  fireEvent.click(screen.getByRole('button', { name }));
}

describe('ClarifyInterrupt', () => {
  afterEach(() => cleanup());

  it('asks one question with its choices, marks the recommended one and sends the pick', () => {
    const onRespond = vi.fn();
    render(<ClarifyInterrupt request={event()} askerName="Marlow" queueSize={1} onRespond={onRespond} />);

    expect(screen.getByText('Question from Marlow')).toBeTruthy();
    expect(screen.getByText(email.question)).toBeTruthy();
    expect(screen.getByText('Recommended')).toBeTruthy();
    expect((screen.getByRole('button', { name: /Send/ }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('radio', { name: 'work@example.com' }));
    send();
    expect(onRespond).toHaveBeenCalledWith({ q0: 'work@example.com' });
  });

  it('sends a typed Other answer instead of a choice', () => {
    const onRespond = vi.fn();
    render(<ClarifyInterrupt request={event()} queueSize={1} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('radio', { name: /^me@example.com/ }));
    fireEvent.change(screen.getByLabelText('Other answer'), { target: { value: 'other@example.com' } });
    expect((screen.getByRole('radio', { name: 'Other' }) as HTMLInputElement).checked).toBe(true);
    send();
    expect(onRespond).toHaveBeenCalledWith({ q0: 'other@example.com' });
  });

  it('takes a typed answer for an open question', () => {
    const onRespond = vi.fn();
    render(<ClarifyInterrupt request={event({ questions: [notes] })} queueSize={1} onRespond={onRespond} />);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'No thanks' } });
    send();
    expect(onRespond).toHaveBeenCalledWith({ q2: 'No thanks' });
  });

  it('skips a single question as skipped, and Escape skips everything', () => {
    const onRespond = vi.fn();
    render(<ClarifyInterrupt request={event()} queueSize={1} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(onRespond).toHaveBeenLastCalledWith({ q0: null });

    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(onRespond).toHaveBeenLastCalledWith(undefined);
  });

  it('walks a batch one question at a time and sends every answer at the end', () => {
    const onRespond = vi.fn();
    render(
      <ClarifyInterrupt
        request={event({ questions: [email, plans, notes] })}
        askerName="Marlow"
        queueSize={1}
        onRespond={onRespond}
      />
    );
    expect(screen.getByText('Question from Marlow · 1 of 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /^me@example.com/ }));
    send(/Next/);

    expect(screen.getByText('Question from Marlow · 2 of 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Free' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Team' }));
    send(/Next/);

    // Back keeps what was picked.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect((screen.getByRole('checkbox', { name: 'Team' }) as HTMLInputElement).checked).toBe(true);
    send(/Next/);

    expect(screen.getByText('Question from Marlow · 3 of 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Skip question' }));
    expect(onRespond).toHaveBeenCalledWith({ q0: 'me@example.com', q1: ['Free', 'Team'], q2: null });
  });

  it('skips the whole batch with Skip all', () => {
    const onRespond = vi.fn();
    render(<ClarifyInterrupt request={event({ questions: [email, notes] })} queueSize={1} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('button', { name: 'Skip all' }));
    expect(onRespond).toHaveBeenCalledWith(undefined);
  });

  it('shows the answers Hermes kept across a reconnect', () => {
    render(
      <ClarifyInterrupt
        request={event({
          questions: [email, plans],
          answered: { q0: 'typed@example.com', q1: '["Pro"]' },
          replayed: true,
        })}
        queueSize={1}
        onRespond={vi.fn()}
      />
    );
    expect((screen.getByLabelText('Other answer') as HTMLInputElement).value).toBe('typed@example.com');
    send(/Next/);
    expect((screen.getByRole('checkbox', { name: 'Pro' }) as HTMLInputElement).checked).toBe(true);
  });

  it('shows why the answers were not sent and keeps its buttons off while sending', () => {
    render(<ClarifyInterrupt request={event()} queueSize={1} busy error="Could not send" onRespond={vi.fn()} />);
    expect(screen.getByRole('alert').textContent).toBe('Could not send');
    expect((screen.getByRole('button', { name: 'Skip' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
