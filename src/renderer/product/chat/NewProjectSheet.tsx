import React, { useEffect, useId, useState } from 'react';
import { abbreviateHome } from '../../../shared/utils/format';
import type { CodingAgentBusy, CodingFolderInspect } from '../../../shared/types/codingFolders';
import type { ProjectCreateStep, ProjectCreateWhenBusy } from '../../../shared/types/projectCreate';
import { Callout } from '../../components/ui/alert';
import { Sheet, SheetConfirmActions } from '../../components/ui/sheet';
import { StepListRow } from '../../components/ui/step-list';
import { CodingBusyButtons, CodingBusyWarning } from './CodingBusyChoice';
import { stepDetail, stepLook, WAITING_FOR_STACK, stepName, stepRight } from './useProjectCreateSteps';
import { APP_NAME } from '../../../shared/buildIdentity';
import { Button } from '../../components/ui/button';
import { ChoiceRow } from '../../components/ui/choice-row';
import { Switch } from '../../components/ui/switch';
import { Input } from '../../components/ui/input';
import { useCopyText } from '../../components/ui/ownerDocument';
import { CODING_COPY } from './codingCopy';

/**
 * Confirm a project made from a folder (0005), with the coding switch from ADR 0028 §12:
 * on for a git repo, off otherwise, and the consequence stated beside it. Once Create is
 * clicked the sheet shows the create's steps until the project opens.
 */

export interface NewProjectInput {
  name: string;
  coding: boolean;
  whenCodingBusy?: ProjectCreateWhenBusy;
}

interface NewProjectSheetProps {
  folder: CodingFolderInspect | null;
  managed: boolean;
  busy?: boolean;
  error?: string | null;
  /** The running or last create's steps; null shows the form. */
  steps?: ProjectCreateStep[] | null;
  /** A coding task is running: ask whether to wait for it or stop it. */
  codingBusy?: CodingAgentBusy | null;
  /** The project was made, but the coding agent can't open its folder. */
  codingError?: string | null;
  /** The create waits for the agent stack to start: the waiting step says so. */
  waiting?: boolean;
  /** What a create reopened after a relaunch was sent with, for Try again. */
  resumed?: NewProjectInput | null;
  onCreate: (input: NewProjectInput) => void;
  onCancel: () => void;
  /** Stops waiting for the stack; shown in place of the busy button while `waiting`. */
  onGiveUp?: () => void;
}

export function defaultCodingOn(folder: CodingFolderInspect | null, managed: boolean): boolean {
  return Boolean(managed && folder?.isGit && !folder.refuseMessage);
}

export const NewProjectSheet: React.FC<NewProjectSheetProps> = ({
  folder,
  managed,
  busy = false,
  error = null,
  steps = null,
  codingBusy = null,
  codingError = null,
  waiting = false,
  resumed = null,
  onCreate,
  onCancel,
  onGiveUp,
}) => {
  const codingHelpId = useId();
  const open = Boolean(folder?.hostPath);
  const [name, setName] = useState('');
  const [coding, setCoding] = useState(false);
  // What the last Create sent, for Try again.
  const [sent, setSent] = useState<NewProjectInput | null>(null);
  const copyText = useCopyText();
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => setCopyFailed(false), [error]);

  useEffect(() => {
    if (!folder?.hostPath) return;
    setName(folder.name ?? '');
    setCoding(defaultCodingOn(folder, managed));
    setSent(null);
  }, [folder, managed]);

  if (!open || !folder?.hostPath) return null;
  const canCode = managed && !folder.refuseMessage;
  const create = (input: NewProjectInput) => {
    setSent(input);
    onCreate(input);
  };
  const submit = () => {
    if (name.trim()) create({ name: name.trim(), coding: canCode && coding });
  };

  if (steps) {
    const failed = !busy && Boolean(error);
    const shown = sent ?? resumed;
    const title = codingError
      ? `${shown?.name ?? name} is ready`
      : failed
        ? `Couldn’t create ${shown?.name ?? name}`
        : `Creating ${shown?.name ?? name}`;
    const stepsCoding = shown?.coding ?? coding;
    return (
      <Sheet
        open={open}
        onClose={onCancel}
        busy={busy}
        titleId="wb-new-project-title"
        title={title}
        error={error}
        actions={
          codingError ? (
            <Button variant="primary" block type="button" onClick={onCancel}>
              Close
            </Button>
          ) : failed ? (
            <>
              <Button variant="secondary" block type="button" onClick={onCancel}>
                Cancel
              </Button>
              <Button variant="secondary" block type="button" onClick={() => void copyText(error ?? '').then((done) => setCopyFailed(!done))}>
                Copy details
              </Button>
              <Button
                variant="primary"
                block
                type="button"
                onClick={() => (shown ? create(shown) : submit())}
              >
                Try again
              </Button>
            </>
          ) : waiting && onGiveUp ? (
            <Button variant="secondary" block type="button" onClick={onGiveUp}>
              Give up
            </Button>
          ) : (
            <Button variant="primary" block type="button" disabled>
              Creating…
            </Button>
          )
        }
      >
        <div className="wb-field">
          <span>Folder</span>
          <div className="wb-field-static mono">{abbreviateHome(folder.hostPath)}</div>
        </div>
        <ol aria-label="Create steps" className="flex flex-col">
          {steps.map((step) => (
            <StepListRow
              key={step.id}
              step={step.id}
              look={stepLook(step.status)}
              name={stepName(step.id)}
              detail={waiting && step.status === 'waiting' ? WAITING_FOR_STACK : stepDetail(step.id, stepsCoding)}
              right={stepRight(step)}
            />
          ))}
        </ol>
        {codingError ? (
          <Callout variant="warn" layout="stacked" size="sm" className="wb-sheet-banner" role="status">
            <p>{codingError}</p>
            <p>The project is open.</p>
          </Callout>
        ) : null}
        {failed ? (
          <p className="wb-sheet-help">The project wasn’t saved.</p>
        ) : null}
        {failed && copyFailed ? <p className="wb-sheet-error">Couldn’t copy the details.</p> : null}
      </Sheet>
    );
  }

  return (
    <Sheet
      open={open}
      onClose={onCancel}
      busy={busy}
      titleId="wb-new-project-title"
      title={`Start a project from ${folder.name}`}
      error={error}
      actions={
        codingBusy?.busy && canCode && coding ? (
          <>
            <Button variant="secondary" block type="button" disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
            <CodingBusyButtons
              verb="allow"
              look="sheet"
              disabled={busy || !name.trim()}
              onChoose={(mode) =>
                create({
                  name: name.trim(),
                  coding: true,
                  whenCodingBusy: mode === 'stop' ? 'stop' : 'wait',
                })
              }
            />
          </>
        ) : (
          <SheetConfirmActions
            busy={busy}
            onCancel={onCancel}
            confirmLabel={busy ? 'Creating…' : 'Create project'}
            confirmDisabled={!name.trim()}
            onConfirm={submit}
          >
            {canCode && coding ? (
              <span className="wb-sheet-note">{CODING_COPY.restart}</span>
            ) : null}
          </SheetConfirmActions>
        )
      }
    >
      <label className="wb-field">
        <span>Name</span>
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit();
          }}
          disabled={busy}
          autoFocus
        />
      </label>
      <div className="wb-field">
        <span>Folder</span>
        <div className="wb-field-static mono">{abbreviateHome(folder.hostPath)}</div>
      </div>
      <ChoiceRow
        variant="card"
        controlAt="end"
        className="mb-3.5"
        control={
          <Switch
            label="Let the coding agent work here"
            describedBy={codingHelpId}
            checked={canCode && coding}
            disabled={busy || !canCode}
            onChange={setCoding}
          />
        }
        title="Let the coding agent work here"
        descriptionId={codingHelpId}
        description={
          !managed
            ? `This ${APP_NAME} uses your own stack checkout, which manages coding folders itself.`
            : folder.refuseMessage
              ? folder.refuseMessage
              : folder.isGit
                ? `On because this is a git repo. ${CODING_COPY.summary} You can turn it off from the ⋯ menu beside Folders in the sidebar.`
                : `Off because this isn’t a git repo, so changes couldn’t be rolled back. ${CODING_COPY.summary}`
        }
      />
      {codingBusy?.busy && canCode && coding ? (
        <CodingBusyWarning agent={codingBusy} verb="allow" look="sheet" />
      ) : null}
    </Sheet>
  );
};
