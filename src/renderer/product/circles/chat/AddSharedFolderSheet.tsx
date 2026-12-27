import React, { useEffect, useId, useState } from 'react';
import { APP_NAME } from '../../../../shared/buildIdentity';
import type { CircleSnapshot, SharedFolderListing  } from '@boundary/circles/shared';
import { errorText } from '../../../../shared/utils/errorText';
import { abbreviateHome, formatBytes } from '../../../../shared/utils/format';
import { Callout } from '../../../components/ui/alert';
import { Field } from '../../../components/ui/field';
import { Sheet, SheetConfirmActions } from '../../../components/ui/sheet';
import { myRole } from './sharedFolderView';
import { Button } from '../../../components/ui/button';
import { ChoiceGroup } from '../../../components/ui/choice-group';
import { ChoiceRow } from '../../../components/ui/choice-row';
import { Radio } from '../../../components/ui/radio';
import { StackCapabilityNote, useStackCapability } from '../../stackCapabilities';
import { Input } from '../../../components/ui/input';
import { NativeSelect } from '../../../components/ui/native-select';
import { useAction } from '../useCircles';
import { THIS_HOST } from '../../thisHost';

const api = () => window.electronAPI.circles;

type UseIn = 'project' | 'existing' | 'none';

/**
 * Add a folder offered in a Circle to this Mac (shared folders spec, Flows: Adding): where it
 * goes, and whether it becomes a project (the default, decision 5). Nothing downloads before this.
 * `onAdded` gets the project's id, or null for none. When the folder was added but its project step
 * failed, it is called with null, the sheet stays open to retry that step alone, and a retry that
 * works calls it again with the id.
 */
export const AddSharedFolderSheet: React.FC<{
  circle: CircleSnapshot;
  folder: SharedFolderListing | null;
  onClose: () => void;
  onAdded: (projectId: string | null) => void;
}> = ({ circle, folder, onClose, onAdded }) => {
  const useInName = useId();
  const [root, setRoot] = useState<string | null>(null);
  const hostFolders = useStackCapability('hostFolders');
  const [useIn, setUseIn] = useState<UseIn>(hostFolders ? 'project' : 'none');
  // The capabilities can answer after the sheet opens.
  useEffect(() => {
    if (!hostFolders) setUseIn('none');
  }, [hostFolders]);
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [existingId, setExistingId] = useState('');
  // Where the folder went, once it is on this Mac and only its project is left to do.
  const [addedAt, setAddedAt] = useState<string | null>(null);
  const { busy, error, run, setError } = useAction();
  const folderKey = folder?.key;
  const folderName = folder?.name;

  useEffect(() => setAddedAt(null), [folderKey]);
  useEffect(() => {
    if (!folderKey || !folderName) return;
    setUseIn(hostFolders ? 'project' : 'none');
    setError(null);
    setRoot(null);
    let live = true;
    void window.electronAPI.projects.list().then((result) => {
      if (!live || !result.success) return;
      const listed = (result.projects ?? []).map((project) => ({ id: project.id, name: project.name }));
      setProjects(listed);
      setExistingId(listed[0]?.id ?? '');
    });
    void api()
      .folderDefaultRoot({ circle: circle.name, name: folderName })
      .then((path) => {
        if (live) setRoot(path);
      });
    return () => {
      live = false;
    };
  }, [folderKey, folderName, circle.name]);

  if (!folder) return null;
  const reader = myRole(folder, circle) === 'reader';

  const change = async () => {
    const chosen = await window.electronAPI.projects.pickFolder();
    if (!chosen.success || chosen.canceled || !chosen.hostPath) return;
    setRoot(`${chosen.hostPath.replace(/\/+$/, '')}/${folder.name}`);
  };

  const location = addedAt ?? root;

  /** The chosen project's id once it has the folder at `at`, null for no project, or why it failed. */
  const useInProject = async (at: string): Promise<{ projectId: string | null } | { failed: string }> => {
    if (useIn === 'none') return { projectId: null };
    const what = useIn === 'project' ? 'the project wasn’t created' : 'it wasn’t added to the project';
    const failed = (reason = 'unknown error') => ({ failed: `${folder.name} is on ${THIS_HOST}, but ${what}: ${reason}` });
    try {
      if (useIn === 'project') {
        const made = await window.electronAPI.projects.createHost({ hostPath: at, name: folder.name });
        return made.success ? { projectId: made.project?.id ?? null } : failed(made.error);
      }
      // An extra folder in that project, read by Hermes (ADR 0028's reference folders).
      const attached = await window.electronAPI.projects.addSourceFolder({ projectId: existingId, hostPath: at });
      return attached.success ? { projectId: existingId } : failed(attached.error);
    } catch (error) {
      return failed(errorText(error));
    }
  };

  const add = async () => {
    if (!location) return;
    if (addedAt && useIn === 'none') {
      onClose();
      return;
    }
    const result = await run(async () => {
      if (!addedAt) {
        const added = await api().folderAdd({ circle: circle.key, key: folder.key, root: location });
        if (added.success === false) return added;
      }
      const used = await useInProject(location);
      if ('projectId' in used) return { success: true, projectId: used.projectId };
      // The folder is on this Mac either way, so the caller hears of it once and a retry skips it.
      if (!addedAt) {
        setAddedAt(location);
        onAdded(null);
      }
      return { success: false, error: used.failed };
    });
    if (!result || result.success === false) return;
    onClose();
    onAdded(result.projectId);
  };

  const confirmLabel = (): string => {
    if (addedAt) {
      if (useIn === 'none') return 'Done';
      if (useIn === 'project') return busy ? 'Creating…' : 'Create project';
      return busy ? 'Adding…' : 'Add to project';
    }
    if (busy) return 'Adding…';
    return folder.offered ? `Add and download ${formatBytes(folder.offered.bytes)}` : 'Add and download';
  };

  const size = folder.offered ? `, ${formatBytes(folder.offered.bytes)}` : '';
  return (
    <Sheet
      open
      onClose={onClose}
      busy={busy}
      titleId="wb-add-shared-folder"
      title={`Add ${folder.name} to ${THIS_HOST}`}
      error={error}
      actions={
        <SheetConfirmActions
          busy={busy}
          onCancel={onClose}
          confirmDisabled={!location || (useIn === 'existing' && !existingId)}
          confirmLabel={confirmLabel()}
          onConfirm={() => void add()}
        />
      }
    >
      <p className="wb-sheet-lede">
        {folder.offered ? `${folder.offered.files.toLocaleString()} files when shared${size}. ` : ''}Changes sync while{' '}
        {APP_NAME} is open.
      </p>
      <Field label="Location" htmlFor="wb-add-shared-folder-root">
        <span className="wb-add-shared-root">
          <Input id="wb-add-shared-folder-root" type="text" className="flex-1 font-mono" value={location ? abbreviateHome(location) : ''} readOnly />
          <Button variant="secondary" block type="button" disabled={busy || addedAt !== null} onClick={() => void change()}>
            Change…
          </Button>
        </span>
      </Field>
      {hostFolders ? null : <StackCapabilityNote capability="hostFolders" size="sm" />}
      <ChoiceGroup kind="radio" aria-label="Use it in">
        {hostFolders ? (
          <ChoiceRow
            variant="card"
            control={<Radio name={useInName} checked={useIn === 'project'} onChange={() => setUseIn('project')} />}
            title={`A new project named ${folder.name}`}
            description="Chats about it start there. The project, its chats and its settings stay yours."
          />
        ) : null}
        {hostFolders && projects.length ? (
          <ChoiceRow
            variant="card"
            control={<Radio name={useInName} checked={useIn === 'existing'} onChange={() => setUseIn('existing')} />}
            title="An existing project"
            description="Added as a reference folder: Hermes reads it there and nothing writes to it. Choose a new project if agents should work in it."
          />
        ) : null}
        <ChoiceRow
          variant="card"
          control={<Radio name={useInName} checked={useIn === 'none'} onChange={() => setUseIn('none')} />}
          title="No project for now"
          description="Only the folder. You can make a project from it later."
        />
      </ChoiceGroup>
      {useIn === 'existing' ? (
        <Field label="Project" htmlFor="wb-add-shared-folder-project">
          <NativeSelect id="wb-add-shared-folder-project" value={existingId} onChange={(event) => setExistingId(event.target.value)}>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </NativeSelect>
        </Field>
      ) : null}
      <Callout size="sm" role={undefined}>
        {reader
          ? 'You can read it; your copy is read-only.'
          : `You can edit it. What you and your agents write here goes to everyone in ${circle.name} who added it.`}{' '}
        If you leave {circle.name}, your copy stays on {THIS_HOST}.
      </Callout>
    </Sheet>
  );
};
