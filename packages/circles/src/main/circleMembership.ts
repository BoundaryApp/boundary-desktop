/**
 * Who belongs to a Circle: invites, the admin's side of answering one (ADR 0032 §5), roles and
 * removal. Changes go in the Circle's log through `CircleAccess`; joining and leaving, which open
 * and close Circles, stay with `CircleNetwork`.
 */
import BlindPairing from 'blind-pairing';
import crypto from 'hypercore-crypto';
import z32 from 'z32';
import { shortKey, type CircleRole } from '../shared';
import {
  deviceProofMessage,
  introIsValid,
  inviteKey,
  type CircleInviteRecord,
  type CircleMemberIntro,
  type CircleMemberRecord,
} from './circleOps';
import type { CircleAccess, OpenCircle } from './openCircle';

const STATUS_REJECTED = 1;
const STATUS_USED = 2;
const STATUS_EXPIRED = 3;

type BlindCandidateRequest = Parameters<NonNullable<Parameters<BlindPairing['addMember']>[0]['onadd']>>[0];

export interface CircleMembershipOptions {
  access: CircleAccess;
  /** Signs this device's intro. */
  identitySecretKey: Buffer;
  /** This device's key, in hex. */
  device: string;
  /** The name other members see. */
  name: () => string;
  log: (message: string, data?: Record<string, unknown>) => void;
  diag: (event: string, data?: Record<string, unknown>) => void;
}

/** Whether anyone but `identity` is an admin. */
export const hasOtherAdmin = (members: CircleMemberRecord[], identity: string): boolean =>
  members.some((member) => member.role === 'admin' && member.identity !== identity);

/** What to tell someone whose invite an admin's device refused. */
export function refusalMessage(err: Error): string {
  const code = (err as Error & { code?: string }).code ?? '';
  if (code.includes('EXPIRED')) return 'That invite has expired. Ask for a new one.';
  if (code.includes('USED')) return 'That invite has already been used. Ask for a new one.';
  return 'That invite was refused. It may have been revoked.';
}

export class CircleMembership {
  constructor(private readonly options: CircleMembershipOptions) {}

  /** This device's intro for a Circle whose writer core is `writer`. */
  intro(writer: Buffer): CircleMemberIntro {
    const { access, device, identitySecretKey, name } = this.options;
    const signature = crypto.sign(deviceProofMessage(device, writer.toString('hex')), identitySecretKey);
    return {
      identity: access.identity,
      name: name(),
      writer: writer.toString('hex'),
      device,
      signature: signature.toString('hex'),
    };
  }

  /** A new invite code, good for one person until `expiresAt` or until it is revoked. */
  async createInvite(key: string, expiresAt: number): Promise<{ id: string; code: string; expires: number }> {
    const circle = this.options.access.circle(key);
    const { id, invite, publicKey, expires } = BlindPairing.createInvite(circle.base.key, { expires: expiresAt });
    const record = { id: id.toString('hex'), publicKey: publicKey.toString('hex'), expires };
    await this.options.access.append(circle, { type: 'invite', invite: record });
    this.options.diag('invite.created', { circle: shortKey(key), invite: shortKey(record.id), expiresInH: Math.round((expires - Date.now()) / 3_600_000) });
    return { id: record.id, code: z32.encode(invite), expires };
  }

  async revokeInvite(key: string, id: string): Promise<void> {
    await this.options.access.append(this.options.access.circle(key), { type: 'revoke-invite', id });
  }

  async setRole(key: string, identity: string, role: CircleRole): Promise<void> {
    const circle = this.options.access.circle(key);
    if (role === 'member') await this.revokeInvitesFrom(circle, identity);
    await this.options.access.append(circle, { type: 'set-role', identity, role });
  }

  async removeMember(key: string, identity: string): Promise<void> {
    const circle = this.options.access.circle(key);
    await this.revokeInvitesFrom(circle, identity);
    await this.options.access.append(circle, { type: 'remove-member', identity });
  }

  /**
   * An invite stops working when its creator stops being an admin. Uses the `revoke-invite`
   * operation, so `apply` is unchanged, and goes first because a demoted author can't revoke.
   */
  async revokeInvitesFrom(circle: OpenCircle, identity: string): Promise<void> {
    const { members, invites } = circle.state;
    if (!hasOtherAdmin(members, identity)) return;
    const now = Date.now();
    for (const invite of invites) {
      if (invite.createdBy !== identity || invite.revoked || invite.usedBy) continue;
      if (invite.expires && invite.expires < now) continue;
      await this.options.access.append(circle, { type: 'revoke-invite', id: invite.id });
    }
  }

  /** An online admin's side of an invite (ADR 0032 §5). */
  async admit(circle: OpenCircle, candidate: BlindCandidateRequest): Promise<void> {
    const id = candidate.inviteId.toString('hex');
    const invite = (await circle.view.get(inviteKey(id)))?.value as CircleInviteRecord | undefined;
    const outcome = (result: string) => this.options.diag('invite.admit', { circle: shortKey(circle.secrets.key), invite: shortKey(id), result });
    if (!invite) return outcome('unknown-invite');
    // A reply, even a refusal, is sealed to the request's session, which `open` reads.
    candidate.open(Buffer.from(invite.publicKey, 'hex'));
    let intro: unknown;
    try {
      intro = JSON.parse(candidate.userData!.toString('utf8'));
    } catch {
      outcome('bad-intro-json');
      return candidate.deny({ status: STATUS_REJECTED });
    }
    if (!introIsValid(intro, { verify: crypto.verify })) {
      outcome('bad-intro');
      return candidate.deny({ status: STATUS_REJECTED });
    }
    const { format } = intro as { format?: unknown };
    if (!Number.isInteger(format) || (format as number) < circle.state.format) {
      // Without this, a build that can't apply this Circle's operations would skip them and diverge.
      outcome('old-build');
      return candidate.deny({ status: STATUS_REJECTED });
    }
    const admitted = () => circle.state.members.some((member) => member.writer === (intro as CircleMemberIntro).writer);
    // The invitee asks again until it hears back; one already added just hears back again.
    if (!(invite.usedBy === intro.identity && admitted())) {
      if (invite.revoked) {
        outcome('revoked');
        return candidate.deny({ status: STATUS_REJECTED });
      }
      if (invite.usedBy) {
        outcome('used');
        return candidate.deny({ status: STATUS_USED });
      }
      if (invite.expires && invite.expires < Date.now()) {
        outcome('expired');
        return candidate.deny({ status: STATUS_EXPIRED });
      }
      await this.options.access.append(circle, { type: 'add-member', member: intro, invite: id });
      if (!admitted()) {
        outcome('add-skipped');
        return candidate.deny({ status: STATUS_REJECTED });
      }
      outcome('added');
    } else {
      outcome('re-confirmed');
    }
    candidate.confirm({ key: circle.base.key, encryptionKey: circle.base.encryptionKey! });
    this.options.log('admitted a member', { circle: shortKey(circle.secrets.key) });
  }
}
