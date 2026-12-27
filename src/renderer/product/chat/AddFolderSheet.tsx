import React, { useEffect, useId, useState } from 'react';
import { abbreviateHome } from '../../../shared/utils/format';
import type { CodingFolderInspect } from '../../../shared/types/codingFolders';
import { Sheet } from '../../components/ui/sheet';
import { NewFolderForm, type FolderAccess, type NewFolderInput } from './NewFolderForm';
import type { CodingChangeMode } from './codingFoldersStore';
import { useCodingGrant } from './useCodingGrant';
import { CodingBusyButtons, CodingBusyWarning } from './CodingBusyChoice';
import { APP_NAME } from '../../../shared/buildIdentity';
import { useBuiltinAgentName } from '../useBuiltinAgentName';
import { Button } from '../../components/ui/button';
import { ChoiceGroup } from '../../components/ui/choice-group';
import { ChoiceRow } from '../../components/ui/choice-row';
import { Radio } from '../../components/ui/radio';
import { StackCapabilityNote, useStackCapability } from '../stackCapabilities';
import { CODING_COPY, codingHermesAsksLine } from './codingCopy';
import { THIS_HOST } from '../thisHost';

/**
 * Add a folder to a project (ADR 0028, mock flow 1): pick it, choose Code in it or Use as
 * reference, then confirm coding access. Reference folders keep the 0013 source flow.
 */

type Step = 'pick' | 'new' | 'access' | 'confirm';

interface AddFolderSheetProps {
  open: boolean;
  projectName: string;
  /** False when Boundary drives a developer stack: coding is offered as a command only. */
  managed: boolean;
  command?: string | null;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onReference: (hostPath: string) => void;
  onCode: (hostPath: string, mode: CodingChangeMode) => void;
  /** New folder… (ADR 0028 §8): create it, then grant or add as reference. */
  onCreateFolder: (input: NewFolderInput) => void;
}

export const AddFolderSheet: React.FC<AddFolderSheetProps> = ({
  open,
  projectName,
  managed,
  command = null,
  busy = false,
  error = null,
  onCancel,
  onReference,
  onCode,
  onCreateFolder,
}) => {
  const accessName = useId();
  const agentName = useBuiltinAgentName();
  const [step, setStep] = useState<Step>('pick');
  const [folder, setFolder] = useState<CodingFolderInspect | null>(null);
  const [access, setAccess] = useState<FolderAccess>('reference');
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const hostFolders = useStackCapability('hostFolders');
  const { agent, check, reset } = useCodingGrant();

  useEffect(() => {
    if (!open) return;
    setStep('pick');
    setFolder(null);
    setAccess('reference');
    setPickError(null);
    reset();
  }, [open, reset]);

  useEffect(() => {
    if (step === 'confirm') void check();
    else reset();
  }, [step, check, reset]);

  if (!open) return null;

  const codeBlocked = !managed || Boolean(folder?.refuseMessage);
  const codeReason = !managed
    ? `This ${APP_NAME} uses your own stack checkout. Run ${command ?? 'make coding-root-add'} there instead.`
    : (folder?.refuseMessage ?? null);

  const choose = (picked: CodingFolderInspect): boolean => {
    if (!picked.success || !picked.hostPath) {
      setPickError(picked.error ?? 'That folder can’t be added.');
      return false;
    }
    setFolder(picked);
    const blocked = !managed || Boolean(picked.refuseMessage);
    setAccess(picked.isGit && !blocked ? 'code' : 'reference');
    setStep('access');
    return true;
  };

  const pick = async () => {
    setPicking(true);
    setPickError(null);
    try {
      const picked = await window.electronAPI.codingFolders.pick();
      if (picked.canceled) return;
      choose(picked);
    } finally {
      setPicking(false);
    }
  };

  // "Use existing folder" from a taken name: it goes through the normal access step.
  const useExisting = async (existing: string) => {
    setPickError(null);
    const inspected = await window.electronAPI.codingFolders.inspectFolder({ hostPath: existing });
    if (!choose(inspected)) setStep('pick');
  };

  const hostPath = folder?.hostPath ?? '';
  const name = folder?.name ?? '';
  const shown = abbreviateHome(hostPath);

  return (
    <Sheet
      open={open}
      onClose={onCancel}
      busy={busy || picking}
      titleId="wb-add-folder-title"
      className="wb-add-folder"
      kickerClassName="wb-sheet-kicker-row"
      kicker={
        <>
          <span title={`Add a folder to ${projectName}`}>Add a folder to {projectName}</span>
          <span>
            {step === 'new'
              ? 'New folder'
              : step === 'pick'
                ? '1 of 3'
                : step === 'access'
                  ? '2 of 3'
                  : '3 of 3'}
          </span>
        </>
      }
    >
      {step === 'pick' ? (
        <>
          <h2 id="wb-add-folder-title">Choose a folder on {THIS_HOST}</h2>
          <p className="wb-sheet-lede">
            Pick a repo the coding agent should work in, or a folder of notes {agentName} should read.
            You choose what agents can do with it next. Starting something new? Create an
            empty folder, ready for a repo.
          </p>
          {pickError ? <p className="wb-sheet-error">{pickError}</p> : null}
          {hostFolders ? null : <StackCapabilityNote capability="hostFolders" />}
          <div className="wb-sheet-actions">
            <Button
              variant="secondary"
              block
              type="button"
              className="is-start"
              disabled={picking || !hostFolders}
              onClick={() => setStep('new')}
            >
              New folder…
            </Button>
            <Button variant="secondary" block type="button" disabled={picking} onClick={onCancel}>
              Cancel
            </Button>
            <Button
              variant="primary"
              block
              type="button"
              disabled={picking || !hostFolders}
              onClick={() => void pick()}
            >
              {picking ? 'Choosing…' : 'Choose folder…'}
            </Button>
          </div>
        </>
      ) : null}

      {step === 'new' ? (
        <NewFolderForm
          managed={managed}
          busy={busy}
          error={error}
          onBack={() => setStep('pick')}
          onUseExisting={(existing) => void useExisting(existing)}
          onCreate={onCreateFolder}
        />
      ) : null}

      {step === 'access' ? (
        <>
          <h2 id="wb-add-folder-title">What should agents do with {name}?</h2>
          <div className="wb-facts">
            <span className="wb-src-pill mono" title={shown}>
              {shown}
            </span>
            <span className={`wb-src-pill ${folder?.isGit ? 'ok' : ''}`}>
              {folder?.isGit ? 'git repo' : 'not a git repo'}
            </span>
          </div>
          <ChoiceGroup kind="radio" aria-label="Access">
            <ChoiceRow
              variant="card"
              control={
                <Radio
                  name={accessName}
                  checked={access === 'code'}
                  disabled={codeBlocked}
                  onChange={() => setAccess('code')}
                />
              }
              title="Code in it"
              description={
                <>
                  {codeReason ??
                    (folder?.isGit
                      ? 'For repos. Recommended because this is a git repo.'
                      : 'For repos. This isn’t a git repo, so the coding agent’s changes can’t be rolled back with git.')}
                  <ul>
                    <li>The coding agent edits files and runs commands</li>
                    <li>{agentName} can read and edit</li>
                  </ul>
                </>
              }
              aside={<span className="wb-src-pill code">Coding</span>}
            />
            <ChoiceRow
              variant="card"
              control={
                <Radio
                  name={accessName}
                  checked={access === 'reference'}
                  onChange={() => setAccess('reference')}
                />
              }
              title="Use as reference"
              description={
                <>
                  For notes and research. Nothing writes to it.
                  <ul>
                    <li>{agentName} reads it and lists it in the project index</li>
                  </ul>
                </>
              }
              aside={<span className="wb-src-pill ok">Read-only</span>}
            />
          </ChoiceGroup>
          {error ? <p className="wb-sheet-error">{error}</p> : null}
          <div className="wb-sheet-actions">
            <Button
              variant="secondary"
              block
              type="button"
              disabled={busy}
              onClick={() => setStep('pick')}
            >
              Back
            </Button>
            {access === 'code' ? (
              <Button variant="primary" block type="button" onClick={() => setStep('confirm')}>
                Continue
              </Button>
            ) : (
              <Button
                variant="primary"
                block
                type="button"
                disabled={busy}
                onClick={() => onReference(hostPath)}
              >
                {busy ? 'Adding…' : 'Add as reference'}
              </Button>
            )}
          </div>
        </>
      ) : null}

      {step === 'confirm' ? (
        <>
          <h2 id="wb-add-folder-title">Give the coding agent access to {name}?</h2>
          <div className="wb-grant">
            <h3>What it can do</h3>
            <ul>
              <li>
                {CODING_COPY.editsIn} <span className="mono">{shown}</span>
              </li>
              <li>{CODING_COPY.commands}</li>
              <li>
                {CODING_COPY.withoutAsking} {codingHermesAsksLine(agentName)}
              </li>
              <li>{CODING_COPY.envHidden}</li>
            </ul>
          </div>
          <div className="wb-grant is-quiet">
            <h3>Where it’s reachable</h3>
            <ul>
              <li>{projectName} lists it under Folders.</li>
              <li>{CODING_COPY.everyProject}</li>
            </ul>
          </div>
          {agent?.busy ? <CodingBusyWarning agent={agent} verb="add" look="sheet" /> : null}
          <div className="wb-sheet-actions">
            <Button variant="secondary" block type="button" onClick={() => setStep('access')}>
              Back
            </Button>
            {agent?.busy ? (
              <CodingBusyButtons
                verb="add"
                look="sheet"
                onChoose={(mode) => onCode(hostPath, mode)}
              />
            ) : (
              <Button
                variant="primary"
                block
                type="button"
                disabled={!agent}
                onClick={() => onCode(hostPath, 'now')}
              >
                {agent ? 'Give coding access' : 'Checking…'}
              </Button>
            )}
            <span className="wb-sheet-note">{CODING_COPY.restart}</span>
          </div>
        </>
      ) : null}
    </Sheet>
  );
};
