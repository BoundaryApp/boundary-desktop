import { useState } from 'react';
import type { AgentProfile } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../shared/types/hermesChannelTypes';
import { AgentMark } from './ConversationMark';
import type { WaitingItem } from './waitingModel';
import { InfoTip } from '../../components/ui/info-tip';
import { Button } from '../../components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/ui/menu';

/**
 * Channel details (quiet start decision 10): what waits in the channel, its members, and Rename
 * and Delete. The scope is in the left header and the chip, so there is no project link.
 */
export function RoomPane({
  channel,
  agents,
  waiting = [],
  onAddMember,
  onRemoveMember,
  onRename,
  onDelete,
}: {
  channel: ChannelRecord;
  agents: AgentProfile[];
  /** What waits for the user in this channel (decision 14). */
  waiting?: readonly WaitingItem[];
  onAddMember?: (agentSlug: string) => void;
  onRemoveMember?: (agentSlug: string) => void;
  onRename?: () => void;
  onDelete?: () => void;
}) {
  const [addOpen, setAddOpen] = useState(false);
  // Built-in first, then everyone else not already in the room.
  const addable = agents
    .filter((a) => !channel.memberSlugs.includes(a.slug))
    .sort((a, b) => Number(b.builtIn) - Number(a.builtIn));
  return (
    <div className="wb-insp-pane">
      <div className="wb-insp-ident">
        <span>
          <span className="who-name">#{channel.slug}</span>
          <span className="who-meta">
            {channel.memberSlugs.length}{' '}
            {channel.memberSlugs.length === 1 ? 'member' : 'members'} · posts stay in the
            room
          </span>
        </span>
      </div>
      {waiting.length > 0 ? (
        <ul className="wb-insp-waiting" aria-label="Waiting for you">
          {waiting.map((item) => (
            <li key={item.key}>{item.line}</li>
          ))}
        </ul>
      ) : null}
      <div className="wb-src-hed">
        <span>
          Members
          <InfoTip label="room members">
            Members read the room’s posts later. @ someone to ask them to answer now.
          </InfoTip>
        </span>
      </div>
      <div className="wb-members">
        {channel.memberSlugs.length === 0 ? (
          <p className="wb-empty">No members yet. Add one below to @ them.</p>
        ) : (
          channel.memberSlugs.map((slug) => {
            const member = agents.find((a) => a.slug === slug);
            const name = member?.displayName ?? slug;
            return (
              <div key={slug} className="wb-member-row">
                <AgentMark agent={{ slug, displayName: name, builtIn: member?.builtIn }} />
                <span className="wb-member-copy">
                  <span className="name" title={name}>
                    {name}
                  </span>
                  {member?.builtIn ? <span className="sub">Default agent</span> : null}
                </span>
                {onRemoveMember ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    className="wb-member-remove"
                    aria-label={`Remove ${name} from #${channel.slug}`}
                    title={`Remove ${name} from #${channel.slug}`}
                    onClick={() => onRemoveMember(slug)}
                  >
                    Remove
                  </Button>
                ) : null}
              </div>
            );
          })
        )}
      </div>
      {onAddMember && addable.length > 0 ? (
        <Menu open={addOpen} onOpenChange={setAddOpen}>
          <MenuTrigger>
            <button type="button" className="wb-link-row">
              Add a member…
            </button>
          </MenuTrigger>
          <MenuContent side="bottom" align="start">
            {addable.map((agent) => (
              <MenuItem
                key={agent.slug}
                icon={<AgentMark agent={agent} size={14} />}
                onSelect={() => onAddMember(agent.slug)}
              >
                {agent.displayName}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      ) : null}
      {onRename || onDelete ? (
        <div className="wb-insp-actions">
          {onRename ? (
            <Button variant="secondary" size="sm" type="button" onClick={onRename}>
              Rename…
            </Button>
          ) : null}
          {onDelete ? (
            <Button variant="secondary" size="sm" type="button" onClick={onDelete}>
              Delete…
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
