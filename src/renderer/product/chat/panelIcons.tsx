import React from 'react';

/** Icons for the project's panel (quiet start decision 4). */

export const PlusIcon: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <path d="M7 2.75v8.5M2.75 7h8.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
);

export const MoreIcon: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <circle cx="3" cy="7" r="0.9" />
    <circle cx="7" cy="7" r="0.9" />
    <circle cx="11" cy="7" r="0.9" />
  </svg>
);

export const FolderIcon: React.FC = () => (
  <svg className="wb-pp-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.5h5.999a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" strokeLinejoin="round" />
  </svg>
);

export const ChevronIcon: React.FC = () => (
  <svg className="wb-pp-chev" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M6 3.5L10.5 8 6 12.5" />
  </svg>
);
