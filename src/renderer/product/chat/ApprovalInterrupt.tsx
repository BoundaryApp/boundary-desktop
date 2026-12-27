import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  HermesApprovalChoice,
  HermesChatApprovalEvent,
} from '../../../shared/types/hermesChat';
import {
  approvalAlwaysDescription,
  approvalCommandCollapsed,
  approvalKicker,
  approvalWhy,
} from './approvalCopy';
import { calendarAlwaysDescription, calendarApprovalCopy, calendarSlugFromServer } from './calendarApprovalCopy';
import { InterruptCard, InterruptConfirm } from '../../components/ui/interrupt-card';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/ui/menu';

interface ApprovalInterruptProps {
  approval: HermesChatApprovalEvent;
  queueSize: number;
  busy?: boolean;
  /** Why the last answer was not sent. */
  error?: string | null;
  onRespond: (choice: HermesApprovalChoice) => void;
}

/** The account's display name for a `calendar-<slug>` server, once the list has loaded. */
function useCalendarAccountName(server: string | undefined): string | null {
  const slug = server ? calendarSlugFromServer(server) : null;
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    setName(null);
    if (!slug) return;
    let alive = true;
    try {
      void window.electronAPI.calendars
        .list()
        .then((result) => {
          const account = result.accounts.find((a) => a.slug === slug);
          if (alive && account) setName(account.name);
        })
        .catch((): void => undefined);
    } catch {
      /* No calendar API in this window: the card falls back to the slug. */
    }
    return () => {
      alive = false;
    };
  }, [slug]);
  return name;
}

export const ApprovalInterrupt: React.FC<ApprovalInterruptProps> = ({
  approval,
  queueSize,
  busy = false,
  error = null,
  onRespond,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmAlways, setConfirmAlways] = useState(false);
  const [commandOpen, setCommandOpen] = useState(
    !approvalCommandCollapsed(approval.command)
  );
  const hostRef = useRef<HTMLDivElement | null>(null);
  const runRef = useRef<HTMLButtonElement | null>(null);

  const accountName = useCalendarAccountName(approval.mcp?.server);
  // Calendar calls get their own layout. A write offers only once and deny; a read, which Hermes
  // v1.0.0 asks about too, keeps Allow this session and Always allow so the asks can stop.
  const calendar = useMemo(() => calendarApprovalCopy(approval.mcp, accountName), [approval.mcp, accountName]);
  const canOnce = approval.choices.includes('once');
  const canDeny = approval.choices.includes('deny');
  const moreChoices = !calendar || calendar.read;
  const canSession = moreChoices && approval.choices.includes('session');
  const canAlways = moreChoices && approval.choices.includes('always');
  const hasMore = canSession || canAlways;
  const command = approval.command?.trim() || '';
  const kicker = approvalKicker(approval);
  const why = approvalWhy(approval);

  useEffect(() => {
    setMenuOpen(false);
    setConfirmAlways(false);
    setCommandOpen(!approvalCommandCollapsed(approval.command));
  }, [approval.rpcRequestId, approval.command]);

  useEffect(() => {
    runRef.current?.focus();
  }, [approval.rpcRequestId]);

  const respond = useCallback(
    (choice: HermesApprovalChoice) => {
      if (busy) return;
      if (!approval.choices.includes(choice)) return;
      setMenuOpen(false);
      setConfirmAlways(false);
      onRespond(choice);
    },
    [approval.choices, busy, onRespond]
  );

  const onEscape = () => {
    if (confirmAlways) setConfirmAlways(false);
    else if (canDeny) respond('deny');
  };

  return (
    <Menu open={menuOpen && hasMore} onOpenChange={setMenuOpen}>
      <InterruptCard
        hostRef={hostRef}
        className={menuOpen ? 'is-menu' : undefined}
        labelledBy="wb-approve-title"
        kicker={calendar ? calendar.kicker : kicker}
        kickerId="wb-approve-title"
        warn={approval.smartDenied}
        queueSize={queueSize}
        busy={busy}
        onEscape={onEscape}
        onEnter={canOnce && !confirmAlways && !menuOpen ? () => respond('once') : undefined}
        aside={
          confirmAlways ? (
            <InterruptConfirm
              titleId="wb-approve-always"
              title={calendar ? `Always allow: ${calendar.kicker}?` : 'Always allow this command?'}
              busy={busy}
              onCancel={() => setConfirmAlways(false)}
              onConfirm={() => respond('always')}
              confirmLabel="Always allow"
            >
              <p>{calendar ? calendarAlwaysDescription() : approvalAlwaysDescription()}</p>
              {command && !calendar ? <pre className="cmd mono">{command}</pre> : null}
            </InterruptConfirm>
          ) : null
        }
      >
        {calendar ? (
          <div className="wb-approve-event">
            {calendar.title ? <p className="title">{calendar.title}</p> : null}
            {calendar.rows.length ? (
              <dl>
                {calendar.rows.map((row) => (
                  <React.Fragment key={row.label}>
                    <dt>{row.label}</dt>
                    <dd className={row.mono ? 'mono' : undefined}>{row.value}</dd>
                  </React.Fragment>
                ))}
              </dl>
            ) : null}
          </div>
        ) : (
          <p className="why">{why}</p>
        )}
        {command && !calendar ? (
          <>
            {approvalCommandCollapsed(approval.command) ? (
              <button
                type="button"
                className="cmd-toggle"
                onClick={() => setCommandOpen((open) => !open)}
              >
                Command
              </button>
            ) : null}
            {commandOpen || !approvalCommandCollapsed(approval.command) ? (
              <pre className="cmd mono">{command}</pre>
            ) : null}
          </>
        ) : null}
        {error ? (
          <p className="wb-credential-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="wb-approve-actions">
          {canOnce ? (
            <button
              ref={runRef}
              type="button"
              className="run"
              disabled={busy}
              onClick={() => respond('once')}
            >
              {calendar ? calendar.once : 'Run'} <kbd>↵</kbd>
            </button>
          ) : null}
          {canDeny ? (
            <button
              type="button"
              className="reject"
              disabled={busy}
              onClick={() => respond('deny')}
            >
              {calendar ? calendar.deny : 'Reject'}
            </button>
          ) : null}
          {hasMore ? (
            <MenuTrigger>
              <button type="button" className="more" disabled={busy}>
                More
              </button>
            </MenuTrigger>
          ) : null}
        </div>
        {hasMore ? (
          <MenuContent side="top" align="end">
            {canSession ? (
              <MenuItem
                disabled={busy}
                description="Same pattern until this chat ends."
                onSelect={() => respond('session')}
              >
                Allow this session
              </MenuItem>
            ) : null}
            {canAlways ? (
              <MenuItem
                disabled={busy}
                description="Durable allowlist. Confirm next."
                onSelect={() => {
                  setMenuOpen(false);
                  setConfirmAlways(true);
                }}
              >
                Always allow…
              </MenuItem>
            ) : null}
          </MenuContent>
        ) : null}
      </InterruptCard>
    </Menu>
  );
};
