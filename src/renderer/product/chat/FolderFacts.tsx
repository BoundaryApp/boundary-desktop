import React from 'react';
import { abbreviateHome } from '../../../shared/utils/format';
import { contentsLine, formatWhen, type FolderContentsFacts } from './folderContents';
import { THIS_HOST } from '../thisHost';

/**
 * The facts block a delete or removal review leads with (ADR 0028 §11, ADR 0067): the folder,
 * what's in it and when it last changed, plus an Added row when the sheet knows where it came from.
 */
export const FolderFacts: React.FC<{
  facts: FolderContentsFacts & { lastChanged?: string | null };
  hostPath: string;
  added?: string;
}> = ({ facts, hostPath, added }) => (
  <dl className="wb-inv">
    <div>
      <dt>Folder</dt>
      <dd className="mono">{abbreviateHome(hostPath)}</dd>
    </div>
    <div>
      <dt>Contents</dt>
      <dd>{contentsLine(facts)}</dd>
    </div>
    <div>
      <dt>Last changed</dt>
      <dd>{formatWhen(facts.lastChanged)}</dd>
    </div>
    {added != null ? (
      <div>
        <dt>Added</dt>
        <dd>{added}</dd>
      </div>
    ) : null}
  </dl>
);

/** The risk line for commits that exist only on this Mac, with what that means for the sheet's action. */
export const UnsharedCommitsRisk: React.FC<{ count: number; detail?: string }> = ({ count, detail }) => (
  <li className="is-bad">
    <span aria-hidden="true">!</span>
    <span>
      <b>
        {count} {count === 1 ? 'commit exists' : 'commits exist'} only on {THIS_HOST}.
      </b>
      {detail ? <> {detail}</> : null}
    </span>
  </li>
);
