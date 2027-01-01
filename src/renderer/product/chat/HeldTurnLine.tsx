import React from 'react';
import type { HermesChatPhaseEvent, HermesHeldTurn, HermesRunningTurn } from '../../../shared/types/hermesChat';
import { CANCEL_HELD, RUN_HELD_NOW, WAITING_FOR_MODEL } from './chatLabels';
import { cancelHeldTurn, runHeldNow } from './heldActions';

/** A chat's name and how to open it, as the chat screen resolves a session id. */
export type ChatLink = { label: string; open: () => void } | null;

/**
 * The open chat's held send, if it has one. The phase event carries its place while this screen
 * hears it; the running list carries it for a chat opened later, or held before a restart.
 */
export const LiveHeldLine: React.FC<{
  turn: HermesRunningTurn | null;
  phaseEvent: HermesChatPhaseEvent | null;
  sessionId: string | null;
  resolveChat?: (sessionId: string) => ChatLink;
}> = ({ turn, phaseEvent, sessionId, resolveChat }) => {
  const listed = turn?.admission === 'held' ? turn : null;
  const requestId = phaseEvent?.held ? phaseEvent.requestId : listed?.requestId;
  if (!requestId) return null;
  const chatIds = turn?.requestId === requestId ? turn.sessionIds : sessionId ? [sessionId] : [];
  return (
    <HeldTurnLine
      held={phaseEvent?.held ?? listed?.held}
      resolveChat={resolveChat}
      onRunNow={() => runHeldNow(requestId)}
      // A post its channel already shows can't be taken back.
      onCancel={listed?.posted ? undefined : () => void cancelHeldTurn(requestId, chatIds)}
    />
  );
};

function waitText({ waitingFor, model, ahead }: HermesHeldTurn): string {
  if (waitingFor === 'server') return 'Waiting for the local model';
  if (waitingFor === 'step') return 'Waiting for the plan’s step to finish';
  const to = `Waiting to switch to ${model}`;
  return ahead > 0 ? `${to} · ${ahead} ${ahead === 1 ? 'reply' : 'replies'} to finish` : to;
}

/**
 * Under a sent message that waits in Boundary (workload plan Phase 1): what it waits for, **Run
 * now** when only a server slot is missing, and **Cancel**. Main sends session ids only; names
 * come from the chat list. With no `held`, its place isn't known yet.
 */
const HeldTurnLine: React.FC<{
  held?: HermesHeldTurn;
  resolveChat?: (sessionId: string) => ChatLink;
  onRunNow: () => void;
  onCancel?: () => void;
}> = ({ held, resolveChat, onRunNow, onCancel }) => {
  const server = held?.waitingFor === 'server' ? held : null;
  const names = (server?.runningSessionIds ?? []).map((id, index) => {
    const link = resolveChat?.(id) ?? null;
    return (
      <React.Fragment key={id}>
        {index > 0 ? ', ' : null}
        {link ? (
          <button type="button" className="wb-held-chat" onClick={link.open}>
            {link.label}
          </button>
        ) : (
          'another chat'
        )}
      </React.Fragment>
    );
  });
  return (
    <div className="wb-msg">
      <p className="wb-phase-line wb-held-line" role="status">
        <i className="wb-working-dot is-held" aria-hidden />
        <span>
          {held ? waitText(held) : WAITING_FOR_MODEL}
          {server && server.ahead > 1 ? ` · ${server.ahead} ahead` : null}
          {names.length > 0 ? <> · answering in {names}</> : null}
        </span>
        {server ? (
          <button type="button" className="wb-ending-act" onClick={onRunNow}>
            {RUN_HELD_NOW}
          </button>
        ) : null}
        {onCancel ? (
          <button type="button" className="wb-ending-act" onClick={onCancel}>
            {CANCEL_HELD}
          </button>
        ) : null}
      </p>
    </div>
  );
};
