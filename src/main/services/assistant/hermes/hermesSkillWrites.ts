import {
  SKILL_MANAGE_TOOL,
  parsePendingSkillWrites,
  pendingSkillDiff,
  readsWeb,
  skillWriteOpCount,
  skillWriteOps,
  skillWriteOutcome,
  stagedPendingId,
  type SkillWriteOutcome,
  type SkillWriteResolvePayload,
  type StagedSkillWrite,
} from '../../../../shared/skillWrites';
import { errorText } from '../../../../shared/utils/errorText';
import { sendEvent as send } from '../../../ipc';
import { persistDebugLog } from '../../../persistDebugLog';
import { broadcast } from '../../windows';
import { getHermesGatewaySession } from './hermesGatewaySession';
import { distinctIds } from './hermesSessionIds';
import type { ToolCompleteContext } from './hermesToolReactions';

const LOG_AREA = 'skillWrites';

/**
 * Skill writes Hermes staged that wait on the owner's Save or Don't save, by pending id (CR
 * 0055). Hermes keeps the record itself under `pending/skills/` in the profile's home; Boundary
 * keeps, in memory only, the call's args to show (or Hermes's diff, for a recovered write), and
 * the chat and profile to answer from.
 */
const staged = new Map<string, { write: StagedSkillWrite; profile: string | null }>();

/** One `/skills pending` reconcile per profile at a time. */
const reconciling = new Map<string, Promise<void>>();

function profileKey(profile: string | null | undefined): string | null {
  return profile?.trim() || null;
}

/** A write left main (answered, or Hermes no longer holds it): every window drops its card. */
function forget(pendingId: string): void {
  if (!staged.delete(pendingId)) return;
  broadcast('hermes-chat:skill-write-cleared', { pendingId });
}

/** The `skill_manage` reaction: a staged result parks the write and shows the card. */
export function noteStagedSkillWrite(context: ToolCompleteContext): void {
  const { tool } = context;
  if (tool.name !== SKILL_MANAGE_TOOL) return;
  const pendingId = stagedPendingId(tool.result);
  if (!pendingId) return;
  // An empty args object counts as missing: Hermes sends {} when it has none.
  const args = tool.args && Object.keys(tool.args).length ? tool.args : context.startArgs;
  const ops = skillWriteOps(args);
  const write: StagedSkillWrite = {
    pendingId,
    sessionId: context.sessionId,
    requestId: context.requestId,
    ops,
    readWeb: context.turnToolNames.some(readsWeb),
    unreadableOps: Math.max(0, skillWriteOpCount(args) - ops.length),
    stagedAt: Date.now(),
  };
  staged.set(pendingId, { write, profile: profileKey(context.profile) });
  persistDebugLog(LOG_AREA, 'staged', {
    pendingId,
    ops: write.ops.length,
    readWeb: write.readWeb,
  });
  send(context.sender, 'hermes-chat:skill-write', write);
}

/**
 * A chat's staged writes, oldest first: those its own turns staged (under its stored or runtime
 * id), then any its profile holds that no turn here reported, as `/skills pending` lists them.
 * Hermes's records don't name a chat, so a recovered write shows in every chat of its profile.
 */
export async function listStagedSkillWrites(sessionId: string, profile: string | null): Promise<StagedSkillWrite[]> {
  const home = profileKey(profile);
  await reconcileSkillWrites(home);
  const gateway = getHermesGatewaySession();
  const storedId = gateway.storedSessionId(sessionId);
  const ids = distinctIds([sessionId, storedId, gateway.runtimeSessionId(storedId), gateway.runtimeSessionId(sessionId)]);
  // A write outlives its turn's runtime id (a Hermes restart or redial resumes the chat under a
  // new one), so match on the stored id too.
  const own = (write: StagedSkillWrite) =>
    ids.includes(write.sessionId) || gateway.storedSessionId(write.sessionId) === storedId;
  return [...staged.values()]
    .filter(({ write, profile: held }) => (write.recovered ? held === home : own(write)))
    .map(({ write }) => (write.recovered ? { ...write, sessionId } : write))
    .sort((a, b) => a.stagedAt - b.stagedAt);
}

/**
 * Matches what main holds for a profile to Hermes's `/skills pending`: a write Hermes no longer
 * lists leaves (answered from another surface), and one main doesn't know is read with `/skills
 * diff <id>` and held as recovered. Best effort: on any failure main keeps what it has.
 */
function reconcileSkillWrites(profile: string | null): Promise<void> {
  const key = profile ?? '';
  const running = reconciling.get(key);
  if (running) return running;
  const run = reconcile(profile)
    .catch((err) => persistDebugLog(LOG_AREA, 'reconcile-failed', { error: errorText(err) }))
    .finally(() => reconciling.delete(key));
  reconciling.set(key, run);
  return run;
}

async function reconcile(profile: string | null): Promise<void> {
  const gateway = getHermesGatewaySession();
  const startedAt = Date.now();
  const listed = parsePendingSkillWrites((await gateway.dispatchProfileCommand('skills', 'pending', profile)).output);
  if (!listed) return;
  const listedIds = new Set(listed.map((line) => line.pendingId));
  let left = 0;
  for (const [pendingId, entry] of [...staged]) {
    // A write staged after the list was asked for may not be in it yet.
    if (entry.profile !== profile || listedIds.has(pendingId) || entry.write.stagedAt >= startedAt) continue;
    forget(pendingId);
    left += 1;
  }
  let recovered = 0;
  for (const line of listed) {
    if (staged.has(line.pendingId)) continue;
    const diff = pendingSkillDiff((await gateway.dispatchProfileCommand('skills', `diff ${line.pendingId}`, profile)).output);
    // Gone while we asked, or its turn reported it meanwhile.
    if (diff === null || staged.has(line.pendingId)) continue;
    staged.set(line.pendingId, {
      profile,
      write: {
        pendingId: line.pendingId,
        sessionId: '',
        requestId: '',
        ops: [],
        readWeb: false,
        unreadableOps: 0,
        stagedAt: Date.now(),
        recovered: { summary: line.summary, diff, background: line.background },
      },
    });
    recovered += 1;
  }
  if (left || recovered) persistDebugLog(LOG_AREA, 'reconciled', { listed: listed.length, left, recovered });
}

/**
 * Sends `/skills approve|reject <id>` in the write's profile. The write leaves on saved,
 * discarded and gone (resolved elsewhere); it stays when Hermes failed it or the request didn't
 * reach Hermes. The request is sent once, never retried: a retried approve that had reached
 * Hermes would read as gone.
 */
export async function resolveStagedSkillWrite({
  pendingId,
  choice,
}: SkillWriteResolvePayload): Promise<SkillWriteOutcome> {
  const entry = staged.get(pendingId);
  if (!entry) return 'gone';
  let outcome: SkillWriteOutcome;
  try {
    const { output } = await getHermesGatewaySession().dispatchProfileCommand(
      'skills',
      `${choice} ${pendingId}`,
      entry.profile
    );
    outcome = skillWriteOutcome(choice, output);
  } catch (err) {
    outcome = { failed: errorText(err) };
  }
  if (typeof outcome === 'string') forget(pendingId);
  persistDebugLog(LOG_AREA, 'resolved', {
    pendingId,
    choice,
    recovered: Boolean(entry.write.recovered),
    outcome: typeof outcome === 'string' ? outcome : 'failed',
  });
  return outcome;
}

/** Forget every staged write (tests). */
export function clearStagedSkillWrites(): void {
  staged.clear();
  reconciling.clear();
}
