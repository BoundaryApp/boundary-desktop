import '../../../__tests__/asMac';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { EmptyProjectSheet } from '../EmptyProjectSheet';

describe('EmptyProjectSheet', () => {
  it('points to Folders in the sidebar for adding folders later', () => {
    render(<EmptyProjectSheet open onCreate={() => undefined} onCancel={() => undefined} />);
    expect(screen.getByText(/add folders from this Mac later, under Folders in the sidebar\./)).toBeTruthy();
    expect(screen.queryByText(/Project tab/)).toBeNull();
  });

  it('creates with the trimmed name', () => {
    const onCreate = vi.fn();
    render(<EmptyProjectSheet open onCreate={onCreate} onCancel={() => undefined} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '  Notes  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(onCreate).toHaveBeenCalledWith('Notes');
  });
});
