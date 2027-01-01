import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@boundaryapp/ui/button';
import type { CodingProgressEvent, CodingProgressStep } from '../../../shared/types/codingProgress';
import { formatElapsed, useNowSeconds } from '../../lib/time';
import './codingProgress.css';

/** Without an event for this long, a task may be stuck: the task activity strip's threshold. */
const QUIET_AFTER_S = 180;
/** How near the end counts as reading the newest text. */
const NEAR_END_PX = 24;

function stepText({ tool, detail }: CodingProgressStep): string {
  return detail ? `${tool} ${detail}` : tool;
}

/** What the task is on: a wait or a retry stands in for the step. */
function doing(task: CodingProgressEvent): React.ReactNode {
  if (task.state === 'waiting-permission') return 'waiting for permission';
  if (task.state === 'waiting-answer') return 'waiting for an answer';
  if (task.state === 'retrying') return task.retryMessage ? `retrying: ${task.retryMessage}` : 'retrying';
  if (!task.step) return null;
  return (
    <>
      {task.stepRunning ? 'now: ' : 'last step: '}
      <span className="mono">{stepText(task.step)}</span>
    </>
  );
}

const ENDED = { done: 'Finished in', failed: 'Failed after', stopped: 'Stopped after' } as const;

/** The coding agent's text, following the newest while the reader is at the end of it. */
const Output: React.FC<{ id: string; text: string }> = ({ id, text }) => {
  const box = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (box.current && atEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  return (
    <pre
      id={id}
      ref={box}
      className="wb-coding-output"
      tabIndex={0}
      aria-label="OpenCode output"
      onScroll={({ currentTarget: el }) => {
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_END_PX;
      }}
    >
      {text || 'Nothing written yet.'}
    </pre>
  );
};

/** What OpenCode is doing for a coding task (coding task progress plan, phase 2). */
export const CodingProgressPanel: React.FC<{
  task: CodingProgressEvent;
  onNotice: (text: string) => void;
}> = ({ task, onNotice }) =>
  task.endedAt === undefined ? (
    <RunningTask task={task} onNotice={onNotice} />
  ) : (
    <div className="wb-coding" data-state={task.state}>
      <p className="wb-coding-line">
        <span>
          OpenCode · {ENDED[task.state as keyof typeof ENDED] ?? ENDED.done}{' '}
          {formatElapsed((task.endedAt - task.startedAt) / 1000)}
        </span>
        {task.step ? (
          <span className="wb-coding-step" title={stepText(task.step)}>
            · last step: <span className="mono">{stepText(task.step)}</span>
          </span>
        ) : null}
      </p>
    </div>
  );

const RunningTask: React.FC<{
  task: CodingProgressEvent;
  onNotice: (text: string) => void;
}> = ({ task, onNotice }) => {
  const nowS = useNowSeconds();
  const [open, setOpen] = useState(false);
  const outputId = useId();
  const quietS = nowS - Math.floor(task.lastActivityAt / 1000);
  const what = doing(task);

  const openSession = async (): Promise<void> => {
    const result = await window.electronAPI.codingTasks.open(task.openCodeSessionId).catch((): null => null);
    if (!result?.success) onNotice(result?.error ?? 'Couldn’t open OpenCode.');
  };

  return (
    <div className="wb-coding" data-state={task.state}>
      <p className="wb-coding-line">
        <span>OpenCode · Working · {formatElapsed(nowS - Math.floor(task.startedAt / 1000))}</span>
        <span className="wb-coding-activity" data-quiet={quietS >= QUIET_AFTER_S ? '' : undefined}>
          · last activity {formatElapsed(quietS)} ago
        </span>
        {what ? (
          <span className="wb-coding-step" title={task.state === 'working' && task.step ? stepText(task.step) : undefined}>
            · {what}
          </span>
        ) : null}
      </p>
      <div className="wb-coding-acts">
        <Button
          variant="link"
          size="sm"
          aria-expanded={open}
          aria-controls={open ? outputId : undefined}
          onClick={() => setOpen((was) => !was)}
        >
          Output
        </Button>
        <Button variant="link" size="sm" onClick={() => void openSession()}>
          Open in OpenCode
        </Button>
      </div>
      {open ? <Output id={outputId} text={task.output} /> : null}
    </div>
  );
};
