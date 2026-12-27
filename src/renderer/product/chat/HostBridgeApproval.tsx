import React, { useCallback, useEffect, useRef, useState } from 'react';
import { InterruptCard, InterruptConfirm } from '../../components/ui/interrupt-card';
import type {
  HostBridgeApprovalChoice,
  HostBridgeApprovalEvent,
} from '../../../shared/types/hostBridge';
import { APP_NAME } from '../../../shared/buildIdentity';
import { formatBytes } from '../../../shared/utils/format';
import { Checkbox } from '../../components/ui/checkbox';

interface HostBridgeApprovalProps {
  approval: HostBridgeApprovalEvent;
  queueSize: number;
  busy?: boolean;
  onRespond: (choice: HostBridgeApprovalChoice) => void;
}

/**
 * Consent card for a host tool Hermes called through Boundary's bridge (ADR 0027 §7). It sits in
 * the same composer slot and uses the same styles as Hermes's ApprovalInterrupt (ADR 0006), but
 * Boundary wrote every word on it.
 */
export const HostBridgeApproval: React.FC<HostBridgeApprovalProps> = (props) =>
  props.approval.consequence ? <ConsequenceCard {...props} /> : <AccessCard {...props} />;

/**
 * A `host_run` change Boundary can't undo (ADR 0077 §4). Boundary's title, the loss in one line,
 * the files it read from the call, and **Do it** / **Not now**. Don't ask again is a checkbox
 * beside the buttons, shown only for the kinds of change narrow enough to name. Ticking it renames
 * Do it to **Do it and don't ask again**, so what Enter or a click saves is on the button.
 */
const ConsequenceCard: React.FC<HostBridgeApprovalProps> = ({ approval, queueSize, busy = false, onRespond }) => {
  const consequence = approval.consequence!;
  // The id of the card the person ticked Don't ask again on, so a tick never carries to the next card.
  const [tickedFor, setTickedFor] = useState<string | null>(null);
  const doItRef = useRef<HTMLButtonElement | null>(null);
  const canSave = approval.choices.includes('always') && Boolean(approval.alwaysDescription);
  const dontAsk = canSave && tickedFor === approval.id;

  useEffect(() => {
    doItRef.current?.focus();
  }, [approval.id]);

  const respond = useCallback(
    (choice: HostBridgeApprovalChoice) => {
      if (busy || !approval.choices.includes(choice)) return;
      onRespond(choice);
    },
    [approval.choices, busy, onRespond]
  );
  const doIt = () => respond(dontAsk ? 'always' : 'allow');

  return (
    <InterruptCard
      labelledBy="wb-host-lasting-title"
      kicker={approval.title}
      kickerId="wb-host-lasting-title"
      queueSize={queueSize}
      busy={busy}
      onEscape={() => respond('deny')}
      onEnter={doIt}
    >
      <p className="why">{consequence.loss}</p>
      {consequence.items.length ? (
        <ul className="wb-approve-items">
          {consequence.items.map((item, index) => (
            <li key={`${index}:${item.label}`}>
              <span className="mono">{item.label}</span>
              {item.size === null ? null : <span className="size">{formatBytes(item.size)}</span>}
            </li>
          ))}
          {consequence.more > 0 ? <li className="more-items">and {consequence.more} more</li> : null}
        </ul>
      ) : null}
      {consequence.command ? <pre className="cmd mono">{consequence.command}</pre> : null}
      <div className="wb-approve-actions">
        <button ref={doItRef} type="button" className="run" disabled={busy} onClick={doIt}>
          {consequence.handBack ? 'Get the command' : dontAsk ? "Do it and don't ask again" : 'Do it'} <kbd>↵</kbd>
        </button>
        <button type="button" className="reject" disabled={busy} onClick={() => respond('deny')}>
          Not now
        </button>
        {canSave ? (
          <label className="wb-approve-dontask">
            <Checkbox
              checked={dontAsk}
              disabled={busy}
              onChange={(event) => setTickedFor(event.target.checked ? approval.id : null)}
            />
            {approval.alwaysDescription}
          </label>
        ) : null}
      </div>
    </InterruptCard>
  );
};

const AccessCard: React.FC<HostBridgeApprovalProps> = ({
  approval,
  queueSize,
  busy = false,
  onRespond,
}) => {
  const [confirmAlways, setConfirmAlways] = useState(false);
  const allowRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setConfirmAlways(false);
    allowRef.current?.focus();
  }, [approval.id]);

  const respond = useCallback(
    (choice: HostBridgeApprovalChoice) => {
      if (busy || !approval.choices.includes(choice)) return;
      setConfirmAlways(false);
      onRespond(choice);
    },
    [approval.choices, busy, onRespond]
  );

  return (
    <InterruptCard
      labelledBy="wb-host-approve-title"
      kicker={`On this computer · ${approval.title}`}
      kickerId="wb-host-approve-title"
      queueSize={queueSize}
      busy={busy}
      onEscape={() => (confirmAlways ? setConfirmAlways(false) : respond('deny'))}
      onEnter={confirmAlways ? undefined : () => respond('allow')}
      aside={
        confirmAlways ? (
          <InterruptConfirm
            titleId="wb-host-approve-always"
            title={`Always allow: ${approval.title.toLowerCase()}?`}
            busy={busy}
            onCancel={() => setConfirmAlways(false)}
            onConfirm={() => respond('always')}
            confirmLabel="Always allow"
          >
            <p>{approval.alwaysDescription}</p>
          </InterruptConfirm>
        ) : null
      }
    >
      <p className="why">Hermes is asking {APP_NAME} to do this on your computer.</p>
      <pre className="cmd mono">{approval.detail}</pre>
      <div className="wb-approve-actions">
        <button
          ref={allowRef}
          type="button"
          className="run"
          disabled={busy}
          onClick={() => respond('allow')}
        >
          Allow <kbd>↵</kbd>
        </button>
        <button type="button" className="reject" disabled={busy} onClick={() => respond('deny')}>
          Deny
        </button>
        {approval.choices.includes('always') ? (
          <button
            type="button"
            className="more"
            disabled={busy}
            onClick={() => setConfirmAlways(true)}
          >
            Always allow…
          </button>
        ) : null}
      </div>
    </InterruptCard>
  );
};
