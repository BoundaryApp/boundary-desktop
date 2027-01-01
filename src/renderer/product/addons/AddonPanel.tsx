import React from 'react';

/** A titled box on an add-on's page, with an optional lead line. */
export const Panel: React.FC<{ title: string; lead?: React.ReactNode; children?: React.ReactNode }> = ({
  title,
  lead,
  children,
}) => (
  <section className="flex flex-col gap-2 rounded-lg border border-line bg-surface-1 p-4">
    <h2 className="font-medium text-fg">{title}</h2>
    {lead ? <p className="text-xs leading-relaxed text-fg-muted">{lead}</p> : null}
    {children}
  </section>
);

/** The end of a failed run's log. */
export const LogTail: React.FC<{ lines: string[] }> = ({ lines }) => (
  <pre className="max-h-48 max-w-full overflow-auto rounded-md border border-line bg-surface-0 p-2 font-mono text-2xs whitespace-pre-wrap text-fg-muted">
    {lines.join('\n')}
  </pre>
);
