import React, { useCallback, useEffect, useId, useState } from 'react';
import { abbreviateHome } from '../../shared/utils/format';
import type { CodingGrantRow } from '../../shared/types/codingFolders';
import type { HermesProjectRecord } from '../../shared/types/hermesProjectTypes';
import { Sheet } from '../components/ui/sheet';
import { ProjectGlyph } from './chat/ProjectGlyph';
import { DeleteFolderSheet } from './chat/DeleteFolderSheet';
import {
  applyCodingFoldersResult,
  dismissCodingError,
  queueCodingChange,
  runCodingChange,
  useCodingFolders,
} from './chat/codingFoldersStore';
import { folderKey } from './chat/codingFolderView';
import { InfoTip } from '../components/ui/info-tip';
import { APP_NAME } from '../../shared/buildIdentity';
import { Callout } from '../components/ui/alert';
import { TrashNotice } from './TrashNotice';
import { Button } from '../components/ui/button';
import { ChoiceGroup } from '../components/ui/choice-group';
import { ChoiceRow } from '../components/ui/choice-row';
import { Radio } from '../components/ui/radio';
import { StackCapabilityNote, useStackCapability } from './stackCapabilities';
import { SettingsSection } from '../components/settings/SettingsSection';
import { useBuiltinAgentName } from './useBuiltinAgentName';
import { THIS_HOST, TRASH } from './thisHost';

/**
 * Settings › Coding agent (ADR 0028 §2, mock flow 4): every folder the coding agent can reach,
 * machine-wide, with where each came from. Folders are granted per project but mounted for
 * every project, so this is the one place that shows the real picture.
 */

type RemoveChoice = 'reference' | 'none' | 'delete';

function originLabel(grant: CodingGrantRow): string {
  switch (grant.origin) {
    case 'project-folder':
      return 'project folder';
    case 'chat':
      return 'from a chat';
    case 'new-folder':
      return 'new folder';
    case 'add':
      return 'Folders list';
  }
}

export function sortGrants(grants: readonly CodingGrantRow[]): CodingGrantRow[] {
  const rank = (grant: CodingGrantRow) => (grant.origin === 'project-folder' ? 0 : 1);
  return [...grants].sort(
    (left, right) => rank(left) - rank(right) || left.resource.localeCompare(right.resource)
  );
}

interface RemoveSheetProps {
  grant: CodingGrantRow | null;
  projectName: string | null;
  onCancel: () => void;
  onRemove: (choice: Exclude<RemoveChoice, 'delete'>) => void;
  onReviewDelete: () => void;
}

const RemoveSheet: React.FC<RemoveSheetProps> = ({
  grant,
  projectName,
  onCancel,
  onRemove,
  onReviewDelete,
}) => {
  const agentName = useBuiltinAgentName();
  const [choice, setChoice] = useState<RemoveChoice>('reference');
  const groupName = useId();
  useEffect(() => {
    setChoice(grant?.projectId ? 'reference' : 'none');
  }, [grant]);
  if (!grant) return null;
  const name = grant.resource.split('/').filter(Boolean).pop() ?? grant.resource;
  const project = projectName ?? 'its project';

  const option = (value: RemoveChoice, title: string, sub: string, disabled = false) => (
    <ChoiceRow
      variant="card"
      control={
        <Radio
          name={groupName}
          checked={choice === value}
          disabled={disabled}
          onChange={() => setChoice(value)}
        />
      }
      title={title}
      description={sub}
    />
  );

  return (
    <Sheet
      open
      onClose={onCancel}
      titleId="wb-remove-coding-title"
      kicker="Remove coding access"
      title={`Stop the coding agent working in ${name}?`}
      actions={
        <>
          <Button variant="secondary" block type="button" onClick={onCancel}>
            Cancel
          </Button>
          {choice === 'delete' ? (
            <Button variant="primary" block type="button" onClick={onReviewDelete}>
              Review folder…
            </Button>
          ) : (
            <Button variant="primary" block type="button" onClick={() => onRemove(choice)}>
              Remove access
            </Button>
          )}
          <span className="wb-sheet-note">Restarts the coding agent</span>
        </>
      }
    >
      <p className="wb-sheet-lede">
        Files stay where they are.{' '}
        {projectName
          ? `${project} can keep the folder as read-only reference, or drop it.`
          : 'No project lists it.'}
      </p>
      <ChoiceGroup kind="radio" aria-label="What to do with the folder">
        {option(
          'reference',
          'Keep as read-only reference',
          `${agentName} can still read it in ${project} chats`,
          !grant.projectId
        )}
        {option(
          'none',
          grant.projectId ? `Remove from ${project}` : 'Remove coding access',
          'Agents can’t see it at all'
        )}
        {option(
          'delete',
          `Delete the folder from ${THIS_HOST}…`,
          `Moves it to the ${TRASH} after you review what’s in it`
        )}
      </ChoiceGroup>
    </Sheet>
  );
};

const CodingSection: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <SettingsSection id="settings-coding" title="Folders the coding agent can reach">
    {children}
  </SettingsSection>
);

export const CodingFoldersPanel: React.FC = () => {
  const coding = useCodingFolders();
  const agentName = useBuiltinAgentName();
  const [projects, setProjects] = useState<HermesProjectRecord[]>([]);
  const [verifying, setVerifying] = useState(false);
  const [removing, setRemoving] = useState<CodingGrantRow | null>(null);
  const [deleting, setDeleting] = useState<CodingGrantRow | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const verify = useCallback(async (force: boolean) => {
    setVerifying(true);
    try {
      applyCodingFoldersResult(await window.electronAPI.codingFolders.verify({ force }));
    } finally {
      setVerifying(false);
    }
  }, []);

  useEffect(() => {
    void verify(false);
    void window.electronAPI.projects
      .list()
      .then((result) => setProjects(result.success ? result.projects : []))
      .catch(() => setProjects([]));
  }, [verify]);

  const projectFor = (grant: CodingGrantRow) =>
    projects.find((project) => project.id === grant.projectId) ?? null;

  const remove = (grant: CodingGrantRow, keep: Exclude<RemoveChoice, 'delete'>) => {
    setRemoving(null);
    void queueCodingChange([grant.resource], (stopRunningTask) =>
      window.electronAPI.codingFolders.remove({ hostPath: grant.resource, keep, stopRunningTask })
    );
  };

  const turnOff = (grant: CodingGrantRow) => {
    if (!grant.projectId) return;
    const projectId = grant.projectId;
    void queueCodingChange([grant.resource], (stopRunningTask) =>
      window.electronAPI.codingFolders.setProjectFolder({ projectId, enabled: false, stopRunningTask })
    );
  };

  const retry = (grant: CodingGrantRow) => {
    void runCodingChange([grant.resource], () => window.electronAPI.codingFolders.retry());
  };

  const hostFolders = useStackCapability('hostFolders');
  if (!hostFolders) {
    return (
      <CodingSection>
        <StackCapabilityNote capability="hostFolders" />
      </CodingSection>
    );
  }

  if (coding.loaded && !coding.managed) {
    return (
      <CodingSection>
        <p className="wb-inference-lead">
          This {APP_NAME} uses your own stack checkout, which manages coding folders itself. Add one
          there with <span className="mono">{coding.command ?? 'make coding-root-add'}</span>.
        </p>
      </CodingSection>
    );
  }

  const grants = sortGrants(coding.grants);

  return (
    <CodingSection>
      <p className="wb-inference-lead">
        Chats in every project can reach these folders.
        <InfoTip label="coding folders">
          You add folders from a project’s Folders list. They all go to one coding agent, so a folder
          added for one project is also reachable from chats in your other projects.
        </InfoTip>
      </p>

      {notice ? <TrashNotice notice={notice} onDismiss={() => setNotice(null)} /> : null}
      {/* Remove, Turn off and Retry all report failures through the store's error. */}
      {coding.error ? (
        <Callout variant="destructive" layout="row" size="sm" className="wb-insp-callout" role="alert">
          <p>{coding.error.message}</p>
          <Button variant="secondary" size="sm" type="button" onClick={dismissCodingError}>
            Dismiss
          </Button>
        </Callout>
      ) : null}

      {grants.length === 0 ? (
        <div className="wb-coding-empty">
          <p>No folders yet. Add one from a project’s Folders list.</p>
        </div>
      ) : (
        <ul className="wb-coding-list" aria-label="Folders the coding agent can reach">
          {grants.map((grant) => {
            const project = projectFor(grant);
            const pending = coding.pending[folderKey(grant.resource)];
            return (
              <li key={grant.resource} className="wb-coding-row">
                <div className="wb-coding-main">
                  <span className="wb-coding-path mono">{abbreviateHome(grant.resource)}</span>
                  <span className="wb-coding-from">
                    {project ? <ProjectGlyph project={project} inline size={16} /> : null}
                    <span
                      className="wb-coding-from-label"
                      title={`${project?.name ?? 'Home'} · ${originLabel(grant)}`}
                    >
                      {project?.name ?? 'Home'} · {originLabel(grant)}
                    </span>
                  </span>
                </div>
                <span className="wb-coding-status">
                  {pending ? (
                    <span className={`wb-src-pill ${pending === 'queued' ? 'warn' : 'busy'}`}>
                      {pending === 'queued' ? 'Queued' : 'Updating'}
                    </span>
                  ) : grant.state === 'not-visible' ? (
                    <span className="wb-src-pill bad">Not visible</span>
                  ) : (
                    <span className="wb-src-pill code">Coding</span>
                  )}
                </span>
                <span className="wb-coding-agent">
                  {grant.state === 'not-visible'
                    ? '–'
                    : grant.hermesPending
                      ? `${agentName} after restart`
                      : `${agentName} can edit`}
                </span>
                <span className="wb-coding-act">
                  {grant.state === 'not-visible' ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={Boolean(pending)}
                      onClick={() => retry(grant)}
                    >
                      Retry
                    </Button>
                  ) : null}
                  {grant.origin === 'project-folder' ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={Boolean(pending)}
                      onClick={() => turnOff(grant)}
                    >
                      Turn off
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={Boolean(pending)}
                      onClick={() => setRemoving(grant)}
                    >
                      Remove…
                    </Button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      <div>
        <Button
          variant="secondary"
          size="sm"
          type="button"
          disabled={verifying}
          onClick={() => void verify(true)}
        >
          {verifying ? 'Checking…' : 'Check again'}
        </Button>
      </div>

      <div className="wb-coding-never">
        <div>
          <b>Your home folder</b>
          <span className="mono">~</span> is never shared whole.
        </div>
        <div>
          <b>The whole disk</b>
          <span className="mono">/</span>, system folders and ~/Library are refused.
        </div>
        <div>
          <b>{APP_NAME}’s own data</b>
          Keys, chats and app state stay out of reach.
        </div>
      </div>

      <RemoveSheet
        grant={removing}
        projectName={removing ? (projectFor(removing)?.name ?? null) : null}
        onCancel={() => setRemoving(null)}
        onRemove={(keep) => removing && remove(removing, keep)}
        onReviewDelete={() => {
          setDeleting(removing);
          setRemoving(null);
        }}
      />
      <DeleteFolderSheet
        hostPath={deleting?.resource ?? null}
        projectName={deleting ? (projectFor(deleting)?.name ?? null) : null}
        onClose={() => setDeleting(null)}
        onDeleted={(name) => {
          setDeleting(null);
          setNotice(`Moved ${name} to the ${TRASH}.`);
        }}
      />
    </CodingSection>
  );
};
