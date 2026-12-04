import React from 'react';

export const OnlineDot: React.FC<{ online: boolean }> = ({ online }) => (
  <i className={`wb-online-dot${online ? '' : ' is-off'}`} role="img" aria-label={online ? 'Online' : 'Offline'} />
);
