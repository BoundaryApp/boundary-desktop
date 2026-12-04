import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantStackLifecycleSnapshot } from '../../../shared/types/assistantStack';
import { StackLinkCallout } from '../StackLinkCallout';

const stack = vi.hoisted(() => ({ snapshot: { phase: 'ready', services: [] } as AssistantStackLifecycleSnapshot }));
vi.mock('../assistantStack', () => ({
  useAssistantStackLifecycle: () => stack.snapshot,
}));

const reconnecting = (reason: string | null = null): AssistantStackLifecycleSnapshot => ({
  phase: 'ready',
  services: [],
  link: { state: 'reconnecting', host: 'ana@pc.example.com', since: Date.now(), attempts: 2, reason },
});

describe('StackLinkCallout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders nothing at 4 999 ms after the drop, and the title at 5 000 ms', () => {
    stack.snapshot = reconnecting();
    render(<StackLinkCallout />);
    act(() => void vi.advanceTimersByTime(4999));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(screen.getByRole('alert', { name: 'Reconnecting to the agent stack on ana@pc.example.com…' })).toBeTruthy();
  });

  it('says in plain words why, such as a Mac listener needing someone logged in', () => {
    stack.snapshot = reconnecting('listener_not_found');
    render(<StackLinkCallout />);
    act(() => void vi.advanceTimersByTime(5000));
    expect(screen.getByRole('alert').textContent).toMatch(/On a Mac the listener runs only while someone is logged in/);
  });

  it('Try now asks main to reconnect at once', () => {
    stack.snapshot = reconnecting();
    render(<StackLinkCallout />);
    act(() => void vi.advanceTimersByTime(5000));
    fireEvent.click(screen.getByRole('button', { name: 'Try now' }));
    expect(window.electronAPI.assistantStack.reconnectNow).toHaveBeenCalled();
  });

  it('renders nothing without a dropped connection', () => {
    stack.snapshot = { phase: 'ready', services: [] };
    render(<StackLinkCallout />);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
