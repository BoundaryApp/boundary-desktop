import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import { Sheet, SheetConfirmActions } from '../../components/ui/sheet';
import { Callout } from '../../components/ui/alert';
import { Button } from '../../components/ui/button';
import { Textarea } from '../../components/ui/textarea';
import { useSheetAction } from '../../components/ui/use-sheet-action';

interface SoulFile {
  hash: string;
  missing: boolean;
  legacyRules: boolean;
}

/**
 * An agent's whole SOUL.md, edited in the app (ADR 0075 §4). Saving sends the hash the text was
 * read with, so a file changed since (by another sheet, a card's Apply or an outside editor)
 * asks to overwrite or reload rather than being lost. `initialText` is a proposal from a
 * soul-draft card: it fills the editor, and the file's own hash still guards the save.
 */
export function SoulSheet({
  agent,
  initialText,
  onClose,
  onSaved,
}: {
  agent: AgentProfile;
  initialText?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const sheet = useSheetAction();
  const { setError } = sheet;
  const [text, setText] = useState(initialText ?? '');
  const [file, setFile] = useState<SoulFile | null>(null);
  const [conflict, setConflict] = useState(false);
  const proposal = useRef(initialText);

  const load = useCallback(async () => {
    setFile(null);
    setConflict(false);
    const result = await window.electronAPI.agents.readSoul({ slug: agent.slug });
    if (!result.success) {
      setError(result.error ?? 'Could not read SOUL.md.');
      return;
    }
    setError(null);
    setFile({ hash: result.hash ?? '', missing: Boolean(result.missing), legacyRules: Boolean(result.legacyRules) });
    // A proposal fills the editor once; Reload replaces it with the file.
    if (proposal.current === undefined) setText(result.text ?? '');
    proposal.current = undefined;
  }, [agent.slug, setError]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = (force: boolean) => {
    if (!file || !text.trim()) return;
    void sheet.run(async () => {
      const result = await window.electronAPI.agents.saveSoul({
        slug: agent.slug,
        text,
        baseHash: file.hash,
        ...(force ? { force: true } : {}),
      });
      if (!result.success) {
        sheet.setError(result.error ?? 'Could not save SOUL.md.');
        return;
      }
      if (result.conflict) {
        setConflict(true);
        return;
      }
      onSaved();
    });
  };

  return (
    <Sheet
      open
      onClose={() => sheet.dismiss(onClose)}
      busy={sheet.busy}
      className="wb-sheet-wide"
      titleId="wb-soul-sheet-title"
      title={`${agent.displayName}’s soul`}
      error={sheet.error}
      actions={
        <SheetConfirmActions
          busy={sheet.busy}
          onCancel={() => sheet.dismiss(onClose)}
          confirmLabel="Save"
          confirmDisabled={!file || !text.trim() || conflict}
          onConfirm={() => save(false)}
        />
      }
    >
      <p className="wb-sheet-lede">Changes apply to new chats.</p>
      {file?.missing ? (
        <p className="wb-sheet-help">There’s no SOUL.md yet, so Hermes uses its stock identity.</p>
      ) : null}
      {file?.legacyRules ? (
        <p className="wb-sheet-help">
          This soul may still hold rules that now come from the app. You can delete them here.
        </p>
      ) : null}
      <Textarea
        aria-label="SOUL.md"
        className="mono"
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={sheet.busy || !file}
        rows={18}
        spellCheck={false}
      />
      {conflict ? (
        <Callout variant="warn" layout="stacked">
          <p>SOUL.md changed since you opened it.</p>
          <div className="wb-callout-actions">
            <Button variant="secondary" type="button" disabled={sheet.busy} onClick={() => void load()}>
              Reload
            </Button>
            <Button variant="primary" type="button" disabled={sheet.busy} onClick={() => save(true)}>
              Overwrite
            </Button>
          </div>
        </Callout>
      ) : null}
    </Sheet>
  );
}
