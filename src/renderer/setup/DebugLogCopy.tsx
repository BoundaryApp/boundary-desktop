import React, { useState } from 'react';
import { CheckCircle, ChevronRight, Copy } from 'lucide-react';
import { Button } from '@boundaryapp/ui/button';
import { useCopyText } from '@boundaryapp/ui/ownerDocument';
import { cn } from '@boundaryapp/ui/cn';
import { errorText } from '../../shared/utils/errorText';

type DebugLogCopyProps = {
  path?: string | null;
  className?: string;
};

export const DebugLogCopy: React.FC<DebugLogCopyProps> = ({ path, className }) => {
  const [copied, setCopied] = useState<'log' | 'path' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const copyText = useCopyText();

  const handleCopyLog = async () => {
    setError(null);
    try {
      const { path: logPath, contents } = await window.electronAPI.capability.getDebugLog();
      if (!(await copyText(`Log path: ${logPath}\n\n${contents}`))) {
        setError('Couldn’t copy the debug log.');
        return;
      }
      setCopied('log');
      window.setTimeout(() => setCopied(null), 2000);
    } catch (err) {
      setError(errorText(err, 'Could not copy debug log'));
    }
  };

  const handleCopyPath = async () => {
    if (!path) return;
    setError(null);
    if (!(await copyText(path))) {
      setError('Couldn’t copy the path.');
      return;
    }
    setCopied('path');
    window.setTimeout(() => setCopied(null), 2000);
  };

  return (
    <details className={cn('group text-xs text-fg-faint', className)}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-sm hover:text-fg-muted focus-visible:shadow-(--focus-ring) focus-visible:outline-none">
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 transition-transform duration-(--dur-fast) group-open:rotate-90"
        />
        Troubleshooting
      </summary>
      <div className="mt-2 space-y-2 pl-4.5">
        <p>Share the debug log if you ask for help.</p>
        {path && <p className="break-all font-mono text-fg-muted">{path}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={() => void handleCopyLog()}>
            {copied === 'log' ? <CheckCircle aria-hidden="true" /> : <Copy aria-hidden="true" />}
            {copied === 'log' ? 'Copied log' : 'Copy log'}
          </Button>
          {path && (
            <Button type="button" variant="secondary" size="sm" onClick={() => void handleCopyPath()}>
              {copied === 'path' ? 'Copied path' : 'Copy path'}
            </Button>
          )}
        </div>
        {error && <p className="text-danger">{error}</p>}
      </div>
    </details>
  );
};
