import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FormError } from '../alert';
import { InlineConfirm } from '../inline-confirm';
import { Sheet } from '../sheet';

describe('FormError', () => {
  it('is an alert in the sheet error style, with any extra class', () => {
    render(<FormError className="wb-vault-row-error">Wrong password.</FormError>);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('Wrong password.');
    expect(alert.tagName).toBe('P');
    expect(alert.className).toBe('wb-sheet-error wb-vault-row-error');
  });

  it('renders nothing when empty', () => {
    const { container } = render(
      <>
        <FormError>{null}</FormError>
        <FormError>{undefined}</FormError>
        <FormError>{''}</FormError>
        <FormError>{false}</FormError>
      </>
    );
    expect(container.childElementCount).toBe(0);
  });

  it('leaves the announcement to an alert around it', () => {
    render(
      <div role="alert">
        <FormError announce={false}>Couldn’t restart.</FormError>
      </div>
    );
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByText('Couldn’t restart.').className).toBe('wb-sheet-error');
  });

  it.each([{ variant: 'dialog' }, { variant: 'side' }] as const)('announces a $variant sheet’s error', (look) => {
    const sheet = (error: string | null) => (
      <Sheet open {...look} onClose={vi.fn()} label="Rename" error={error} />
    );
    const { rerender } = render(sheet(null));
    expect(screen.queryByRole('alert')).toBeNull();
    rerender(sheet('That slug is taken.'));
    expect(screen.getByRole('alert').textContent).toBe('That slug is taken.');
  });

  it('announces an inline confirm’s error', () => {
    render(
      <InlineConfirm label="Remove" confirmLabel="Remove" error="Couldn’t remove it." onCancel={vi.fn()} onConfirm={vi.fn()}>
        Remove it?
      </InlineConfirm>
    );
    expect(screen.getByRole('alert').textContent).toBe('Couldn’t remove it.');
  });
});
