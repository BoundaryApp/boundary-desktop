import { fireEvent, screen } from '@testing-library/react';

/**
 * Opens one of search's Go to pages (ADR 0084 §8) with the left header's search button: how the
 * chat screen reaches All chats, Mentions and Tasks since their panel rows went.
 */
export function goToPage(page: 'All chats' | 'Mentions' | 'Tasks'): void {
  fireEvent.click(screen.getByRole('button', { name: 'Search and go to' }));
  fireEvent.click(screen.getByRole('option', { name: new RegExp(`^${page}`) }));
}
