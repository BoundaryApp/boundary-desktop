import React from 'react';

/** The word for a member's presence. "Away" is only Sharing's away mode. */
export const presenceWord = (online: boolean): string => (online ? 'Online' : 'Offline');

export const OnlineDot: React.FC<{ online: boolean }> = ({ online }) => (
  <i className={`wb-online-dot${online ? '' : ' is-off'}`} role="img" aria-label={presenceWord(online)} />
);
