import React, { useEffect, useRef } from 'react';
import { InterruptCard } from '../../components/ui/interrupt-card';
import {
  skillDescription,
  skillWriteName,
  type SkillWriteChoice,
  type SkillWriteOp,
  type StagedSkillWrite,
} from '../../../shared/skillWrites';
import { APP_NAME } from '../../../shared/buildIdentity';

/**
 * A skill the agent wants to save, staged by Hermes until the owner decides (CR 0055). It sits in
 * the composer slot (ADR 0006) and shows every operation of the call in full, so what is saved is
 * what was read. A saved skill is in every later chat with the agent, so Enter does nothing here:
 * only the Save button saves.
 */
export const SkillWriteInterrupt: React.FC<{
  write: StagedSkillWrite;
  queueSize: number;
  busy?: boolean;
  error?: string | null;
  onRespond: (choice: SkillWriteChoice) => void;
}> = ({ write, queueSize, busy = false, error, onRespond }) => {
  const saveRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => saveRef.current?.focus(), [write.pendingId]);
  const { recovered } = write;
  const created = write.ops.find((op) => op.action === 'create');
  const name = skillWriteName(write) ?? 'skill';
  const skillMd = created?.content ?? write.ops.find((op) => op.content !== undefined)?.content;
  const description = skillMd ? skillDescription(skillMd) : null;
  // Save approves the whole staged call, so it needs every operation on the card (or, for a
  // recovered write, Hermes's diff of all of it).
  const hidden = recovered ? !recovered.diff.trim() : write.unreadableOps > 0 || write.ops.length === 0;
  // Hermes's gist names a create (`batch(1 ops: create) on tidy`, `create 'tidy' — …`).
  const creates = recovered ? /\bcreate\b/.test(recovered.summary) : Boolean(created);
  const title = creates ? name : `Change skill ${name}`;

  return (
    <InterruptCard
      className="wb-skill-write"
      labelledBy="wb-skill-write-title"
      kicker="Save a skill?"
      warn={write.readWeb}
      queueSize={queueSize}
      busy={busy}
      onEscape={() => onRespond('reject')}
    >
      <h3 id="wb-skill-write-title">{title}</h3>
      {description ? <p className="why">{description}</p> : null}
      {recovered?.summary ? <p className="why mono">{recovered.summary}</p> : null}
      {write.readWeb ? (
        <p className="why is-warn">
          This turn read a web page. Text from it could have shaped this skill, and a saved skill is in
          every later chat with this agent.
        </p>
      ) : null}
      {recovered ? (
        <p className="why">
          {recovered.background
            ? 'Hermes’s background review staged this write after a chat, not during one.'
            : `${APP_NAME} didn’t see the turn that staged this write, so this is Hermes’s own diff, and it can’t tell whether that turn read a web page.`}
        </p>
      ) : null}
      <div className="wb-skill-write-ops">
        {recovered ? (
          <TextBlock text={recovered.diff} />
        ) : (
          write.ops.map((op, index) => <SkillWriteOpView key={index} op={op} />)
        )}
      </div>
      {hidden ? (
        <p className="why is-warn">
          {recovered
            ? 'Hermes showed nothing for this write, so it can’t be saved here.'
            : write.unreadableOps > 0
            ? `${write.unreadableOps} ${write.unreadableOps === 1 ? 'change' : 'changes'} in this write can’t be shown here, so it can’t be saved.`
            : 'This write’s changes can’t be shown here, so it can’t be saved.'}
        </p>
      ) : null}
      {error ? (
        <p className="wb-credential-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wb-approve-actions">
        <button ref={saveRef} type="button" className="run" disabled={busy || hidden} onClick={() => onRespond('approve')}>
          Save
        </button>
        <button type="button" className="reject" disabled={busy} onClick={() => onRespond('reject')}>
          Don’t save
        </button>
      </div>
    </InterruptCard>
  );
};

function TextBlock({ text }: { text: string }) {
  return <pre className="cmd mono">{text}</pre>;
}

function SkillWriteOpView({ op }: { op: SkillWriteOp }) {
  switch (op.action) {
    case 'create':
      return (
        <section>
          <p className="wb-skill-write-label mono">SKILL.md</p>
          <TextBlock text={op.content ?? ''} />
        </section>
      );
    case 'write_file':
      return (
        <section>
          <p className="wb-skill-write-label mono">{op.filePath ?? 'file'}</p>
          <TextBlock text={op.fileContent ?? ''} />
        </section>
      );
    case 'patch':
    case 'edit':
      if (op.oldString === undefined && op.content !== undefined) {
        return (
          <section>
            <p className="wb-skill-write-label">New SKILL.md</p>
            <TextBlock text={op.content} />
          </section>
        );
      }
      return (
        <section>
          <p className="wb-skill-write-label">
            {op.filePath ? <span className="mono">{op.filePath}</span> : 'SKILL.md'}
            {op.replaceAll ? ', every match' : ''}
          </p>
          <p className="wb-skill-write-label">Replace</p>
          <TextBlock text={op.oldString ?? ''} />
          <p className="wb-skill-write-label">With</p>
          <TextBlock text={op.newString ?? ''} />
        </section>
      );
    case 'remove_file':
      return <p className="why">Removes {op.filePath ?? 'a file'} from {op.name}.</p>;
    case 'delete':
      return <p className="why is-warn">Deletes the skill {op.name} and its files.</p>;
  }
}
