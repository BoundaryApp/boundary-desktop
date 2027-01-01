import path from 'node:path';
import type { HostBridgeApprovalEvent, HostChangeEntry } from '../../../shared/types/hostBridge';
import type { RouteCheck } from './agentAppAccess';
import type { ApprovalOutcome, HostBridgeStopWatch } from './approvals';
import type { AuditEntry } from './auditLog';
import { APPROVAL_TIMEOUT_MS, HOST_CALL_BUDGET_MS } from './callTimeouts';
import type { ToolCallResult } from './mcpProtocol';
import type { RecentProblem } from './recentProblems';
import type { HostRunRequest, HostRunResult } from './hostRunner';
import type { SystemRun } from './hostRunSystem';
import type { SystemRunRequest, SystemRunResult } from './hostRunSystemRunner';
import { writeFileAttributionCommand } from './hostCallAttribution';
import type { HostChanges } from './hostChanges';
import type { RestoreArea } from './restoreArea';
import { type LastingReason, type PredictedWrite, type Prediction } from './hostRunPredict';
import { describeLasting, LASTING_CAPABILITY, type ConsequenceDeps, type LastingCase } from './hostConsequence';
import {
  SIGNUP_REPORT_STATUSES,
  SIGNUP_REPORT_TEXT_MAX,
  SIGNUP_STEPS,
  type SignupReport,
} from '../../../shared/providerSignupRuns';
import {
  CLIPBOARD_MAX,
  HOST_RUN_COMMAND_MAX,
  HOST_RUN_TIMEOUT_DEFAULT_S,
  HOST_RUN_TIMEOUT_MAX_S,
  isHostToolName,
  NOTIFY_BODY_MAX,
  NOTIFY_TITLE_MAX,
  PICK_MAX_FILES,
  PICKED_FILE_GRANT_MS,
  PURPOSE_MAX,
  READ_FILE_MAX_BYTES,
  SETUP_KINDS,
  SIGNUP_RUN_ID_MAX,
  URL_MAX,
  WRITE_FILE_MAX_CHARS,
  type HostToolName,
} from './toolCatalog';
import { APP_NAME } from '../../../shared/buildIdentity';
import { hostRunKeptLine } from '../../../shared/hostRunLabel';
import { readProposal, readStepReport, type StepReport } from '../../../shared/stepPlans';
import { errorText } from '../../../shared/utils/errorText';
import { isOneOf } from '../../../shared/utils/isOneOf';

/**
 * Runs one host-tool call in main: read the arguments, check for a standing grant, ask the user
 * if there is none, act, and record what happened (ADR 0027 §7). Every path writes one audit
 * entry, and the audit never holds clipboard text or file contents, only sizes and paths.
 * Dependencies are passed in so tests can drive each path.
 */

/** Main's answers for the tools that report on the app itself (ADR 0040). */
export interface AgentAppSource {
  /** Whether this build and the applied model route allow the tools now. */
  check(): Promise<RouteCheck>;
  status(): Promise<Record<string, unknown>>;
  problems(): RecentProblem[];
}

export interface HostChangeDeps {
  /** Whether originals are kept and changes recorded: macOS, the feature flag on, level Standard. */
  available(): boolean;
  /** Which chat turn a bridge call belongs to; null when it can't be told. */
  claim(args: { command: string; cwd: string }, at: number): { sessionId: string; turnKey: string } | null;
  restore: Pick<RestoreArea, 'keep'>;
  /** Writes the entry, files pending, before the call runs; it survives a quit mid-call. */
  begin(entry: Parameters<HostChanges['begin']>[0]): Promise<void>;
  /** Reads the after-state and makes the entry visible and undoable; `owner` sets a turn it lacks. */
  finish(id: string, owner?: { sessionId: string; turnKey: string }): Promise<HostChangeEntry>;
  /** Forgets a begun entry whose call failed, and drops its originals. */
  discard(id: string): Promise<void>;
  /** The path a write to `p` lands on: the parent's real path plus the final name, or the link's target. */
  resolvePath(p: string): Promise<string>;
  newId(): string;
}

export interface HostToolDeps {
  hasGrant(capability: string, resource?: string): boolean;
  addGrant(capability: string, resource?: string, expiresAt?: string | null): void;
  /** `timeoutMs` shortens the card's `APPROVAL_TIMEOUT_MS` when the call needs time left to run afterwards. */
  requestApproval(
    request: Omit<HostBridgeApprovalEvent, 'id' | 'expiresAt' | 'choices'>,
    timeoutMs?: number
  ): Promise<ApprovalOutcome>;
  /** Resolves `shown` once the OS confirms it, `unconfirmed` if it doesn't say within a few seconds. */
  showNotification(title: string, body: string): Promise<'shown' | 'unconfirmed'>;
  openExternal(url: string): Promise<void>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  /** Native open dialog; resolves the chosen absolute paths, or none when cancelled. */
  pickFiles(options: { message: string; multiple: boolean; extensions: string[] }): Promise<string[]>;
  /** Native save dialog; resolves the chosen absolute path, or null when cancelled. */
  chooseSavePath(options: { defaultName: string }): Promise<string | null>;
  /** Ties a call to the chat turns running now, so it can tell when one of them was stopped. */
  watchTurnStop(): HostBridgeStopWatch;
  /** Size of a regular file, or null when the path isn't one. */
  fileSize(filePath: string): Promise<number | null>;
  readFile(filePath: string): Promise<Buffer>;
  writeFile(filePath: string, content: string): Promise<void>;
  now(): number;
  /** Whether any calendar is connected in Services → Calendar. */
  calendarConnected(): boolean;
  /** Stores a sign-up step report on the run `runId` names. */
  recordSignupReport(runId: string, report: SignupReport): 'recorded' | 'unknown' | 'connected';
  /** Whether step plans are switched on. */
  stepPlansOn(): boolean;
  /** Records a report for the step in flight, or says which ids are. */
  reportStep(report: StepReport): { ok: true } | { ok: false; message: string };
  agentApp: AgentAppSource;
  /** `host_run` (ADR 0077 phase 1). */
  hostRun: {
    /** Null when it may run now; otherwise why not, for the agent. */
    refusal(): string | null;
    home(): string;
    /** Whether `cwd` is an existing folder. */
    isFolder(cwd: string): Promise<boolean>;
    /** The real path of `cwd` (symlinks resolved), or null when it can't be resolved. */
    realCwd(cwd: string): Promise<string | null>;
    /**
     * The paths `host_run` can't touch at the level in effect. Worked out once per call, so a grant
     * revoked mid-call can't give the predictor, the planner and the sandbox different lists.
     */
    denyPaths(): string[];
    run(request: HostRunRequest, denyPaths: string[]): Promise<HostRunResult>;
    /** The paths `command` would write when run in `cwd` (phase 2). */
    predict(command: string, cwd: string, denyPaths: string[]): Promise<Prediction>;
    /**
     * Linux: the first predicted write the sandbox can't limit to its own path (a delete or
     * rename needs rights on the whole folder), or null. Absent on macOS, where every one can be.
     */
    unlimitableWrite?(writes: PredictedWrite[], denyPaths: string[]): Promise<string | null>;
    /** Picks the blocked-write hint's wording. */
    platform: NodeJS.Platform;
    /** Sizes and volumes for the consequence card. */
    consequenceDeps(): ConsequenceDeps;
    /** The system run `command` is, or null to keep today's hand-back card (`hostRunSystem.ts`). */
    classifySystem(command: string, cwd: string): Promise<SystemRun | null>;
    /** Runs a classified system run after the card (`hostRunSystemRunner.ts`). */
    runSystem(request: Omit<SystemRunRequest, 'signal'> & { signal?: AbortSignal }): Promise<SystemRunResult>;
    /** Whether `sudo` runs go through the password dialog. Wired to `ELEVATED_RUNS_CHECKED`. */
    elevatedRuns: boolean;
  };
  /**
   * The change ledger (phase 2): what `write_file` and `host_run` use to keep originals and record
   * what a call changed.
   */
  changes: HostChangeDeps;
  audit(entry: AuditEntry): void;
  /** The built-in agent's display name, for approval text. */
  agentName(): string;
}

type Tool = AuditEntry['tool'];

function text(message: string, isError = false): ToolCallResult {
  return { content: [{ type: 'text', text: message }], ...(isError ? { isError: true } : {}) };
}

type Parsed<T> = { value: T } | { error: string };

function unexpected(args: Record<string, unknown>, allowed: string[]): string | null {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  return extra.length ? `Unexpected arguments: ${extra.join(', ')}` : null;
}

function invalid(tool: Tool, args: Record<string, unknown>, error: string, deps: HostToolDeps): ToolCallResult {
  deps.audit({ tool, decision: 'invalid', args, outcome: error });
  return text(`Invalid arguments: ${error}`, true);
}

const DECLINED_TEXT = {
  deny: `The user declined this in ${APP_NAME}. Do not retry it.`,
  timeout: `Nobody answered the approval in ${APP_NAME} within ${APPROVAL_TIMEOUT_MS / 60_000} minutes, so nothing was done.`,
  stopped: `The user stopped this turn in ${APP_NAME} before answering, so nothing was done. Do not retry it.`,
} as const;

/**
 * Ask unless a grant covers the call. `always` (when given) is what "Always allow" would cover;
 * leave it out for calls that must ask every time. Returns the audit decision, or the result to
 * hand back when the user declined.
 */
async function approve(
  deps: HostToolDeps,
  call: {
    tool: Tool;
    read: Record<string, unknown>;
    capability: string;
    title: string;
    detail: string;
    always?: { resource: string; description: string };
  }
): Promise<{ decision: AuditEntry['decision'] } | { result: ToolCallResult }> {
  if (call.always && deps.hasGrant(call.capability, call.always.resource)) return { decision: 'granted' };
  const outcome = await deps.requestApproval({
    capability: call.capability,
    title: call.title,
    detail: call.detail,
    alwaysDescription: call.always?.description,
  });
  if (outcome === 'deny' || outcome === 'timeout' || outcome === 'stopped') {
    deps.audit({
      tool: call.tool,
      decision: outcome === 'timeout' ? 'timeout' : 'denied',
      args: call.read,
      ...(outcome === 'stopped' ? { outcome: 'stopped' } : {}),
    });
    return { result: text(DECLINED_TEXT[outcome], true) };
  }
  if (outcome === 'always' && call.always) deps.addGrant(call.capability, call.always.resource);
  return { decision: outcome === 'always' ? 'always' : 'allowed' };
}

async function attempt(
  deps: HostToolDeps,
  tool: Tool,
  read: Record<string, unknown>,
  failure: string,
  run: () => Promise<ToolCallResult>
): Promise<ToolCallResult> {
  try {
    return await run();
  } catch (err) {
    const message = errorText(err);
    deps.audit({ tool, decision: 'error', args: read, outcome: message });
    return text(`${failure}: ${message}`, true);
  }
}

// ---------------------------------------------------------------------------- desktop_notification

const NOTIFY_DEFAULT_TITLE = `${APP_NAME}`;

/**
 * The error a failed notification hands back. macOS reports a missing notification permission
 * as `UNErrorDomain error 1`, which models misread as a headless environment; say what to do
 * instead. `appName` is the name System Settings lists: Electron in a dev build.
 */
export function notificationFailureMessage(error: string, appName: string): string {
  if (!/\bUNErrorDomain error 1\b/.test(error)) return error;
  return (
    `macOS isn't allowing ${appName} to show notifications. Ask the user to turn on Allow ` +
    `notifications for ${appName} in System Settings → Notifications, then try again. ` +
    "Don't retry before they have."
  );
}

function parseNotifyArgs(args: Record<string, unknown>): Parsed<{ title: string; body: string }> {
  const extra = unexpected(args, ['title', 'body']);
  if (extra) return { error: extra };
  if (args.title !== undefined && typeof args.title !== 'string') return { error: 'title must be a string' };
  // Models sometimes send only a body; a missing title shouldn't cost the notification.
  const title = (typeof args.title === 'string' ? args.title.trim() : '') || NOTIFY_DEFAULT_TITLE;
  if (title.length > NOTIFY_TITLE_MAX) return { error: `title is over ${NOTIFY_TITLE_MAX} characters` };
  if (args.body !== undefined && typeof args.body !== 'string') return { error: 'body must be a string' };
  const body = typeof args.body === 'string' ? args.body.trim() : '';
  if (body.length > NOTIFY_BODY_MAX) return { error: `body is over ${NOTIFY_BODY_MAX} characters` };
  return { value: { title, body } };
}

async function desktopNotification(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'desktop_notification';
  const parsed = parseNotifyArgs(args);
  if ('error' in parsed) return invalid(tool, args, parsed.error, deps);
  const { title, body } = parsed.value;
  const read = { title, body };

  const gate = await approve(deps, {
    tool,
    read,
    // The grant keeps the tool's original name, so "Always allow" answers given before the rename hold.
    capability: 'notify',
    title: 'Show a desktop notification',
    detail: body ? `${title}\n${body}` : title,
    always: { resource: '*', description: `From now on, ${deps.agentName()} can show desktop notifications without asking.` },
  });
  if ('result' in gate) return gate.result;

  return attempt(deps, tool, read, `${APP_NAME} could not show the notification`, async () => {
    const shown = await deps.showNotification(title, body);
    deps.audit({ tool, decision: gate.decision, args: read, outcome: shown });
    return text(
      shown === 'shown'
        ? 'Notification shown.'
        : `${APP_NAME} handed the notification to the system, but the system didn't confirm it appeared. ` +
            `Focus or the notification settings for ${APP_NAME} may be hiding it; it may be in Notification Center.`
    );
  });
}

// ---------------------------------------------------------------------------- open_url

async function openUrl(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'open_url';
  const extra = unexpected(args, ['url']);
  if (extra) return invalid(tool, args, extra, deps);
  const raw = typeof args.url === 'string' ? args.url.trim() : '';
  if (!raw || raw.length > URL_MAX) return invalid(tool, args, `url is required and at most ${URL_MAX} characters`, deps);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid(tool, args, 'url is not a valid URL', deps);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return invalid(tool, args, 'only http and https links can be opened', deps);
  }
  const href = url.toString();
  const host = url.hostname.toLowerCase();
  const read = { url: href };

  const gate = await approve(deps, {
    tool,
    read,
    capability: 'open_url',
    title: 'Open a page in your browser',
    detail: href,
    always: { resource: host, description: `From now on, ${deps.agentName()} can open ${host} pages in your browser without asking.` },
  });
  if ('result' in gate) return gate.result;

  return attempt(deps, tool, read, `${APP_NAME} could not open the page`, async () => {
    await deps.openExternal(href);
    deps.audit({ tool, decision: gate.decision, args: read, outcome: 'opened' });
    return text(`Opened ${href} in the user's browser.`);
  });
}

// ---------------------------------------------------------------------------- clipboard

const PREVIEW_CHARS = 500;

async function clipboardWrite(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'clipboard_write';
  const extra = unexpected(args, ['text']);
  // Argument names only: the audit never holds what would go on the clipboard.
  if (extra) return invalid(tool, { arguments: Object.keys(args) }, extra, deps);
  if (typeof args.text !== 'string') return invalid(tool, { chars: null }, 'text must be a string', deps);
  const value = args.text;
  if (value.length > CLIPBOARD_MAX) return invalid(tool, { chars: value.length }, `text is over ${CLIPBOARD_MAX} characters`, deps);
  const read = { chars: value.length };
  const preview = value.length > PREVIEW_CHARS ? `${value.slice(0, PREVIEW_CHARS)}…\n(${value.length} characters in all)` : value;

  const gate = await approve(deps, {
    tool,
    read,
    capability: 'clipboard_write',
    title: 'Copy to your clipboard',
    detail: preview || '(empty)',
    always: { resource: '*', description: `From now on, ${deps.agentName()} can replace your clipboard without asking.` },
  });
  if ('result' in gate) return gate.result;

  return attempt(deps, tool, read, `${APP_NAME} could not set the clipboard`, async () => {
    await deps.writeClipboard(value);
    deps.audit({ tool, decision: gate.decision, args: read, outcome: 'copied' });
    return text('Copied to the clipboard.');
  });
}

async function clipboardRead(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'clipboard_read';
  const extra = unexpected(args, []);
  if (extra) return invalid(tool, args, extra, deps);
  const read = {};

  // Every read asks: what's on a clipboard changes, and is often a password or a private note.
  const gate = await approve(deps, {
    tool,
    read,
    capability: 'clipboard_read',
    title: 'Read your clipboard',
    detail: `${deps.agentName()} will see the text you last copied.`,
  });
  if ('result' in gate) return gate.result;

  return attempt(deps, tool, read, `${APP_NAME} could not read the clipboard`, async () => {
    const value = await deps.readClipboard();
    deps.audit({ tool, decision: gate.decision, args: read, outcome: `${value.length} chars` });
    if (!value) return text('The clipboard has no text.');
    return text(value.length > CLIPBOARD_MAX ? `${value.slice(0, CLIPBOARD_MAX)}\n…(cut at ${CLIPBOARD_MAX} characters)` : value);
  });
}

// ---------------------------------------------------------------------------- files

/** The result for a dialog call whose turn was stopped: nothing was done with what the user chose. */
function stoppedDialog(deps: HostToolDeps, tool: Tool, read: Record<string, unknown>, done: string): ToolCallResult {
  deps.audit({ tool, decision: 'denied', args: read, outcome: 'stopped' });
  return text(`The user stopped this turn in ${APP_NAME}, so ${done}. Do not retry it.`, true);
}

function parsePickArgs(args: Record<string, unknown>): Parsed<{ purpose: string; multiple: boolean; extensions: string[] }> {
  const extra = unexpected(args, ['purpose', 'multiple', 'extensions']);
  if (extra) return { error: extra };
  const purpose = typeof args.purpose === 'string' ? args.purpose.trim() : '';
  if (!purpose || purpose.length > PURPOSE_MAX) return { error: `purpose is required and at most ${PURPOSE_MAX} characters` };
  if (args.multiple !== undefined && typeof args.multiple !== 'boolean') return { error: 'multiple must be true or false' };
  const rawExtensions = args.extensions ?? [];
  if (!Array.isArray(rawExtensions) || rawExtensions.some((ext) => typeof ext !== 'string')) {
    return { error: 'extensions must be a list of strings' };
  }
  const extensions = (rawExtensions as string[])
    .map((ext) => ext.trim().replace(/^\./, '').toLowerCase())
    .filter((ext) => /^[a-z0-9]{1,10}$/.test(ext));
  return { value: { purpose, multiple: Boolean(args.multiple), extensions } };
}

const PICKED_FILES_NOTE =
  "These paths are on the user's computer, not in your filesystem, so your own file and shell " +
  `tools can't open them. Read each one with ${APP_NAME}'s read_file tool, passing its path exactly.`;

async function pickFiles(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'pick_files';
  const parsed = parsePickArgs(args);
  if ('error' in parsed) return invalid(tool, args, parsed.error, deps);
  const { purpose, multiple, extensions } = parsed.value;
  const read = { purpose, multiple, extensions };

  // As with write_file's Save dialog: no picker for a stopped turn, and files chosen after Stop
  // get no read grant.
  const stop = deps.watchTurnStop();
  const notShared = 'no files were shared';
  if (stop.stopped()) {
    stop.end();
    return stoppedDialog(deps, tool, read, notShared);
  }

  // The picker is the consent: Hermes only ever gets the files the user chooses in it.
  return attempt(deps, tool, read, `${APP_NAME} could not show the file picker`, async () => {
    let picked: string[];
    try {
      picked = await deps.pickFiles({ message: `${deps.agentName()} asks: ${purpose}`, multiple, extensions });
    } finally {
      stop.end();
    }
    if (stop.stopped()) return stoppedDialog(deps, tool, read, notShared);
    const chosen = picked.slice(0, PICK_MAX_FILES);
    if (!chosen.length) {
      deps.audit({ tool, decision: 'denied', args: read, outcome: 'cancelled' });
      return text("The user didn't choose any files.");
    }
    const expiresAt = new Date(deps.now() + PICKED_FILE_GRANT_MS).toISOString();
    const files = [];
    for (const chosenPath of chosen) {
      const resolved = path.resolve(chosenPath);
      deps.addGrant('read_file', resolved, expiresAt);
      files.push({ path: resolved, name: path.basename(resolved), bytes: await deps.fileSize(resolved) });
    }
    deps.audit({ tool, decision: 'allowed', args: read, outcome: files.map((file) => file.path).join('\n') });
    // Hermes runs in a container, so it tends to open these paths with its own file tools and
    // miss. Say so in the result, where it reads it next, rather than only in the tool catalog.
    return text(JSON.stringify({ how_to_read: PICKED_FILES_NOTE, files, readable_until: expiresAt }, null, 2));
  });
}

async function readFile(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'read_file';
  const extra = unexpected(args, ['path']);
  if (extra) return invalid(tool, args, extra, deps);
  const raw = typeof args.path === 'string' ? args.path : '';
  if (!raw || !path.isAbsolute(raw)) return invalid(tool, args, 'path must be an absolute path from pick_files', deps);
  const filePath = path.resolve(raw);
  const read = { path: filePath };

  if (!deps.hasGrant('read_file', filePath)) {
    deps.audit({ tool, decision: 'denied', args: read, outcome: 'not picked' });
    return text(
      `${APP_NAME} only reads files the user chose with pick_files in the last 24 hours. Ask the user to pick this file.`,
      true
    );
  }
  return attempt(deps, tool, read, `${APP_NAME} could not read the file`, async () => {
    const size = await deps.fileSize(filePath);
    if (size === null) {
      deps.audit({ tool, decision: 'error', args: read, outcome: 'not a file' });
      return text('That path is no longer a file.', true);
    }
    if (size > READ_FILE_MAX_BYTES) {
      deps.audit({ tool, decision: 'error', args: read, outcome: `${size} bytes, over the limit` });
      return text(`The file is ${size} bytes; read_file reads up to ${READ_FILE_MAX_BYTES}.`, true);
    }
    const content = (await deps.readFile(filePath)).toString('utf8');
    if (content.includes('\u0000')) {
      deps.audit({ tool, decision: 'error', args: read, outcome: 'binary' });
      return text('The file is not text; read_file reads UTF-8 text files only.', true);
    }
    deps.audit({ tool, decision: 'granted', args: read, outcome: `${size} bytes` });
    return text(content);
  });
}

async function writeFile(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'write_file';
  const extra = unexpected(args, ['suggested_name', 'content']);
  // Argument names only: the audit never holds file contents.
  if (extra) return invalid(tool, { arguments: Object.keys(args) }, extra, deps);
  const suggested = typeof args.suggested_name === 'string' ? path.basename(args.suggested_name.trim()) : '';
  if (!suggested || suggested === '.' || suggested === '..') return invalid(tool, { suggested_name: args.suggested_name }, 'suggested_name is required', deps);
  if (typeof args.content !== 'string') return invalid(tool, { suggested_name: suggested }, 'content must be a string', deps);
  const content = args.content;
  if (content.length > WRITE_FILE_MAX_CHARS) {
    return invalid(tool, { suggested_name: suggested, chars: content.length }, `content is over ${WRITE_FILE_MAX_CHARS} characters`, deps);
  }
  const read = { suggested_name: suggested, chars: content.length };

  // A call that lands after its turn was stopped opens no dialog. Main can't close an open one,
  // so a place chosen after Stop is ignored instead.
  const stop = deps.watchTurnStop();
  if (stop.stopped()) {
    stop.end();
    return stoppedDialog(deps, tool, read, 'nothing was saved');
  }

  // The Save dialog is the consent, every time: the user picks the place and can cancel.
  // Claimed before the dialog: attribution only matches a `tool.start` seen within seconds, and
  // people take longer than that to choose a place.
  const recording = deps.changes.available();
  const attributionArgs = { command: writeFileAttributionCommand(suggested), cwd: deps.hostRun.home() };
  const owner = recording ? deps.changes.claim(attributionArgs, deps.now()) : null;
  return attempt(deps, tool, read, `${APP_NAME} could not save the file`, async () => {
    let target: string | null;
    try {
      target = await deps.chooseSavePath({ defaultName: suggested });
    } finally {
      stop.end();
    }
    if (stop.stopped()) return stoppedDialog(deps, tool, read, 'nothing was saved');
    if (!target) {
      deps.audit({ tool, decision: 'denied', args: read, outcome: 'cancelled' });
      return text('The user cancelled the Save dialog, so nothing was saved. Do not retry it unless they ask.');
    }
    const entryId = recording ? await keepOriginal(deps, target, owner) : null;
    try {
      await deps.writeFile(target, content);
    } catch (err) {
      if (entryId) await deps.changes.discard(entryId).catch((): void => undefined);
      throw err;
    }
    // The file is saved; if the entry can't be finished it has no Undo until next start-up recovers it.
    if (entryId) {
      const late = owner ? undefined : (deps.changes.claim(attributionArgs, deps.now()) ?? undefined);
      await deps.changes.finish(entryId, late).catch((): void => undefined);
    }
    deps.audit({ tool, decision: 'allowed', args: read, outcome: target });
    return text(`Saved to ${target}.`);
  });
}

/**
 * Keeps the file's original and begins its ledger entry before `write_file` overwrites it. The
 * person chose the file in the Save dialog, so a failure here (a network volume, the restore area
 * full) doesn't stop the save: it just has no Undo. Returns the entry id, or null.
 */
async function keepOriginal(
  deps: HostToolDeps,
  target: string,
  owner: { sessionId: string; turnKey: string } | null
): Promise<string | null> {
  const changes = deps.changes;
  const id = changes.newId();
  try {
    const real = await changes.resolvePath(target);
    const op = (await deps.fileSize(real)) === null ? 'create' : 'modify';
    const result = await changes.restore.keep(id, [{ path: real, op }]);
    if (!result.ok) return null;
    const now = deps.now();
    await changes.begin({
      id,
      at: new Date(now).toISOString(),
      command: target,
      cwd: path.dirname(target),
      tool: 'write_file',
      sessionId: owner?.sessionId ?? null,
      turnKey: owner?.turnKey ?? null,
      kept: result.kept,
    });
    return id;
  } catch {
    await changes.discard(id).catch((): void => undefined);
    return null;
  }
}

// ---------------------------------------------------------------------------- offer_setup

/**
 * Nothing happens on the Mac: the renderer draws the Connect a calendar card from the call itself
 * (spec decision 7), so this only checks the call and tells the model what the user sees.
 */
async function offerSetup(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'offer_setup';
  const extra = unexpected(args, ['kind']);
  if (extra) return invalid(tool, args, extra, deps);
  if (!isOneOf(SETUP_KINDS, args.kind)) {
    return invalid(tool, args, `kind must be one of: ${SETUP_KINDS.join(', ')}`, deps);
  }
  const read = { kind: args.kind };
  // Listed only while no calendar is connected, but a Hermes that hasn't reconnected since may
  // still have it.
  if (deps.calendarConnected()) {
    deps.audit({ tool, decision: 'invalid', args: read, outcome: 'already connected' });
    return text(
      `A calendar is already connected in ${APP_NAME}, so no card was shown. If you have no calendar ` +
        'tools, the user has not given you access to it: tell them they can change that in ' +
        'Services → Calendar.',
      true
    );
  }
  deps.audit({ tool, decision: 'allowed', args: read, outcome: 'offered' });
  return text(
    `${APP_NAME} is showing the user a Connect a calendar card under your reply. Say in one sentence ` +
      "that you can't see a calendar yet; don't explain how to connect one."
  );
}

// ---------------------------------------------------------------------------- report_signup_step

/**
 * Records a step report on a provider sign-up run. Hermes sends no chat id with a tool call, so
 * `run` is the only thing that ties the report to a run; `reason` and `next` are text from a web
 * page and stay out of the audit log.
 */
async function reportSignupStep(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'report_signup_step';
  const extra = unexpected(args, ['run', 'step', 'status', 'reason', 'next']);
  if (extra) return invalid(tool, { arguments: Object.keys(args) }, extra, deps);
  const { run, step, status, reason, next } = args;
  const fail = (error: string) => invalid(tool, { arguments: Object.keys(args) }, error, deps);
  if (typeof run !== 'string' || !run || run.length > SIGNUP_RUN_ID_MAX) {
    return fail(`run must be the run id, at most ${SIGNUP_RUN_ID_MAX} characters`);
  }
  if (!isOneOf(SIGNUP_STEPS, step)) {
    return fail(`step must be one of: ${SIGNUP_STEPS.join(', ')}`);
  }
  if (!isOneOf(SIGNUP_REPORT_STATUSES, status)) {
    return fail(`status must be one of: ${SIGNUP_REPORT_STATUSES.join(', ')}`);
  }
  for (const [name, value] of [['reason', reason], ['next', next]] as const) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > SIGNUP_REPORT_TEXT_MAX) {
      return fail(`${name} must be text of at most ${SIGNUP_REPORT_TEXT_MAX} characters`);
    }
  }
  if (status !== 'working' && !(typeof reason === 'string' && reason.trim() && typeof next === 'string' && next.trim())) {
    return fail('reason and next are required when status is waiting or stopped');
  }
  const report: SignupReport = {
    step,
    status,
    at: new Date(deps.now()).toISOString(),
  };
  if (typeof reason === 'string') report.reason = reason;
  if (typeof next === 'string') report.next = next;
  const read = { run: run.slice(0, 8), step: report.step, status: report.status };
  const outcome = deps.recordSignupReport(run, report);
  if (outcome === 'unknown') {
    deps.audit({ tool, decision: 'invalid', args: read, outcome: 'unknown run' });
    return text(
      `${APP_NAME} has no sign-up run with that id, so nothing was recorded. Don't call this tool outside a sign-up ${APP_NAME} started.`,
      true
    );
  }
  if (outcome === 'connected') {
    deps.audit({ tool, decision: 'invalid', args: read, outcome: 'already connected' });
    return text(`${APP_NAME} has already connected this sign-up's key, so nothing was recorded.`, true);
  }
  deps.audit({ tool, decision: 'allowed', args: read, outcome: 'recorded' });
  return text(`Recorded. ${APP_NAME} shows this step on the provider's card.`);
}

// ---------------------------------------------------------------------------- propose_plan

/**
 * Nothing happens on the Mac: the chat draws the plan card from the call itself (ADR 0086 §2), so
 * this only checks the call. The plan's text stays out of the audit log.
 */
async function proposePlan(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'propose_plan';
  // A Hermes that hasn't listed the tools again since the switch went off may still call it.
  if (!deps.stepPlansOn()) {
    deps.audit({ tool, decision: 'denied', args: {}, outcome: 'switched off' });
    return text(`Step plans are switched off in ${APP_NAME}, so no plan was shown. Write the plan in your reply instead.`, true);
  }
  const read = readProposal(args);
  if ('error' in read) {
    // The error can quote a key the model made up, which may hold the plan's text.
    deps.audit({ tool, decision: 'invalid', args: {}, outcome: 'unreadable plan' });
    return text(`Invalid arguments: ${read.error}`, true);
  }
  deps.audit({ tool, decision: 'allowed', args: { steps: read.value.steps.length }, outcome: 'shown' });
  return text(
    `${APP_NAME} is showing the user this plan as a card. They can set rules on each step. Say in one sentence ` +
      "that the plan is ready, then stop and wait for them. Don't start the work."
  );
}

// ---------------------------------------------------------------------------- finish_step

/** Returns at once: any hold is the runner's to make, after the turn ends. */
async function finishStep(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'finish_step';
  const on = deps.stepPlansOn();
  const read = readStepReport(args);
  if ('error' in read) {
    deps.audit({ tool, decision: 'invalid', args: {}, outcome: 'unreadable report' });
    return text(`Invalid arguments: ${read.error}`, true);
  }
  // The outcome only: the summary and question are the user's work, and the ids are the model's text.
  const logged = { outcome: read.value.outcome };
  const recorded = deps.reportStep(read.value);
  if ('message' in recorded) {
    // Switching off lets the step that is running finish, so only its report is still taken.
    if (!on) {
      deps.audit({ tool, decision: 'denied', args: {}, outcome: 'switched off' });
      return text(`Step plans are switched off in ${APP_NAME}, so the step wasn't recorded. Say what you did in your reply instead.`, true);
    }
    deps.audit({ tool, decision: 'invalid', args: logged, outcome: 'refused' });
    return text(recorded.message, true);
  }
  deps.audit({ tool, decision: 'allowed', args: logged, outcome: 'recorded' });
  return text(`Recorded. ${APP_NAME} carries the plan on from here, so end your turn now and don't start another step.`);
}

// ---------------------------------------------------------------------------- app status

/** Runs for every call, because the route can change after Hermes lists the tools. */
async function agentAppRefusal(
  tool: Tool,
  args: Record<string, unknown>,
  deps: HostToolDeps
): Promise<ToolCallResult | null> {
  const extra = unexpected(args, []);
  if (extra) return invalid(tool, { arguments: Object.keys(args) }, extra, deps);
  const check = await deps.agentApp.check();
  if (!('reason' in check)) return null;
  deps.audit({ tool, decision: 'denied', args: {}, outcome: check.reason });
  return text(check.reason, true);
}

async function getAppStatus(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'get_app_status';
  const refused = await agentAppRefusal(tool, args, deps);
  if (refused) return refused;
  return attempt(deps, tool, {}, `${APP_NAME} could not read its status`, async () => {
    const status = await deps.agentApp.status();
    deps.audit({ tool, decision: 'allowed', args: {}, outcome: 'read' });
    return text(JSON.stringify(status));
  });
}

async function getRecentProblems(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'get_recent_problems';
  const refused = await agentAppRefusal(tool, args, deps);
  if (refused) return refused;
  const gate = await approve(deps, {
    tool,
    read: {},
    capability: 'app_diagnostics',
    title: `Read recent ${APP_NAME} errors`,
    detail: 'Times, areas, messages and error names from the debug log, with paths and names removed.',
    always: { resource: '*', description: `From now on, ${deps.agentName()} can read ${APP_NAME}'s recent errors without asking.` },
  });
  if ('result' in gate) return gate.result;
  return attempt(deps, tool, {}, `${APP_NAME} could not read its debug log`, async () => {
    const problems = deps.agentApp.problems();
    deps.audit({ tool, decision: gate.decision, args: {}, outcome: `${problems.length} problems` });
    return text(JSON.stringify(problems));
  });
}

// ---------------------------------------------------------------------------- host_run

const AUDIT_PATHS_MAX = 50;

const DENIED_HINT =
  `Some of this was blocked. Writes are allowed only to paths ${APP_NAME} could read ahead from the command; ` +
  'name each file explicitly, or give the user the command to run.';

type RefusedReason = Extract<LastingReason, 'denied-path'> | 'folder-rights';

const LASTING_WORDING: Record<RefusedReason, string> = {
  'denied-path': "a path the agent can't reach",
  'folder-rights': "it deletes or renames in a folder, which the Linux sandbox can't limit to the files named",
};

/** What the agent hears when the person answers a consequence card with Not now. */
const NOT_NOW_TEXT = 'The user chose not to do this. Say what the command would have done and move on; do not retry it.';
export const CANCELLED_AT_PASSWORD_TEXT =
  'The user cancelled the password prompt. Say what the command would have done and move on; do not retry it.';
const PASSWORD_DIALOG_TIMEOUT_TEXT = `The password prompt or the run in ${APP_NAME} didn't finish before this call's time ran out. If the password was entered, the command may have started and been stopped, so check the result before doing it again. Do not retry it.`;
const STOPPED_ELEVATED_TEXT = `The user stopped this turn in ${APP_NAME} while it waited for the password or ran the command, so the command may not have run, or may have partly run. Check before doing it again. Do not retry it.`;
const STOPPED_RUN_NOTE = `The user stopped this turn in ${APP_NAME}, so the command was stopped before it finished.`;
const SYSTEM_DID_NOT_RUN_TEXT = `The command didn't run: ${APP_NAME} couldn't start it, so nothing changed.`;
const PLIST_CHANGED_TEXT = `The command didn't run: the file it starts changed after the user approved the card, so nothing was started. Do not retry it.`;
export { ELEVATED_RUNS_CHECKED } from './hostRunSystem';
const HAND_BACK_TEXT = `The user wants this done, but ${APP_NAME} can't run it. Give them the exact command to run in Terminal and say what it will do.`;

/** On Linux, writing through to the file is a `modify`, which the sandbox can limit. */
const FOLDER_RIGHTS_HINT =
  'To edit a file in place, write the result to $TMPDIR and copy it back with cat, for example ' +
  '`sed s/a/b/ f > "$TMPDIR/f" && cat "$TMPDIR/f" > f`. Otherwise give';

function lastingRefusal(reason: RefusedReason): string {
  const give = reason === 'folder-rights' ? FOLDER_RIGHTS_HINT : 'Give';
  return `This change can't be undone (${LASTING_WORDING[reason]}), so ${APP_NAME} didn't run it. ${give} the user the exact command and say what it will do.`;
}

function parseHostRunArgs(args: Record<string, unknown>, home: string): Parsed<{ command: string; cwd: string; timeoutS: number }> {
  const extra = unexpected(args, ['command', 'cwd', 'timeout_s']);
  if (extra) return { error: extra };
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command || command.length > HOST_RUN_COMMAND_MAX) return { error: `command is required and at most ${HOST_RUN_COMMAND_MAX} characters` };
  if (args.cwd !== undefined && (typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd))) {
    return { error: 'cwd must be an absolute path' };
  }
  const cwd = typeof args.cwd === 'string' ? path.resolve(args.cwd) : home;
  const timeoutS = args.timeout_s ?? HOST_RUN_TIMEOUT_DEFAULT_S;
  if (typeof timeoutS !== 'number' || !Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > HOST_RUN_TIMEOUT_MAX_S) {
    return { error: `timeout_s must be a whole number from 1 to ${HOST_RUN_TIMEOUT_MAX_S}` };
  }
  return { value: { command, cwd, timeoutS } };
}

/**
 * What the agent reads back: the exit status first, then, for a call that kept originals, the
 * count of them (`hostRunKeptLine`, which the transcript reads for **Kept original**), then each
 * stream that has output.
 */
export function hostRunResultText(
  result: HostRunResult,
  timeoutS: number,
  keptCount: number | null = null,
  platform: NodeJS.Platform = process.platform
): string {
  const status = result.timedOut
    ? `stopped after ${timeoutS} s (timeout)`
    : result.truncated
      ? `stopped after ${result.stdout.length} characters of output (limit)`
      : `exit ${result.exitCode ?? 'unknown'}`;
  const parts = [status];
  if (keptCount !== null) parts.push(hostRunKeptLine(keptCount));
  if (result.stdout) parts.push(`--- stdout ---\n${result.stdout}`);
  if (result.stderr) parts.push(`--- stderr ---\n${result.stderr}`);
  // Landlock refuses a file access with EACCES, so on Linux a blocked write reads "Permission denied".
  const denied = platform === 'linux' ? /operation not permitted|permission denied/i : /operation not permitted|cannot run while sandboxed/i;
  if (denied.test(result.stderr)) parts.push(DENIED_HINT);
  return parts.join('\n');
}

function runAudit(result: HostRunResult): string {
  return [
    result.timedOut ? 'timeout' : `exit ${result.exitCode}`,
    `${result.stdout.length + result.stderr.length} chars`,
    `${result.durationMs} ms`,
    ...(result.helper ? [`helper ${result.helper}`] : []),
  ].join(', ');
}

type HostRunCall = {
  tool: 'host_run';
  command: string;
  cwd: string;
  timeoutS: number;
  read: { command: string; cwd: string };
  /** `deps.now()` when the call arrived, for the bridge's call budget. */
  startedAt: number;
};

/** The shortest a consequence card stays up, even when the run's own time limit eats the budget. */
const LASTING_CARD_MIN_MS = 30_000;

function pathsAudit(writes: PredictedWrite[]): { paths: string[]; pathCount: number } {
  return { paths: writes.slice(0, AUDIT_PATHS_MAX).map((write) => write.path), pathCount: writes.length };
}

/**
 * What a `run` closure hands `askLasting`: a result to report, or why nothing ran (the closure
 * already chose the text and the audit fields, because only it knows).
 */
type LastingRun =
  | { result: HostRunResult; writes: PredictedWrite[]; system?: { elevated: boolean; stopped?: boolean } }
  | { skipped: { text: string; audit: Partial<AuditEntry> } };

/**
 * A change Boundary can't undo (ADR 0077 §4): a saved Don't ask again runs it, otherwise one card in
 * Boundary's words asks. `run` makes the change once the person says Do it; a hand-back card runs
 * nothing and returns the command to the agent.
 */
async function askLasting(
  deps: HostToolDeps,
  call: HostRunCall,
  lasting: LastingCase,
  run: (timeoutMs: number) => Promise<LastingRun>
): Promise<ToolCallResult> {
  const runMs = call.timeoutS * 1000;
  const left = (): number => HOST_CALL_BUDGET_MS - (deps.now() - call.startedAt);
  const card = await describeLasting(lasting, deps.hostRun.consequenceDeps());
  const audit = (decision: AuditEntry['decision'], extra: Partial<AuditEntry> = {}): void =>
    deps.audit({ tool: call.tool, decision, class: 'lasting', args: call.read, ...extra });

  let decision: AuditEntry['decision'];
  if (card.grant && card.coveredBy.some((resource) => deps.hasGrant(LASTING_CAPABILITY, resource))) {
    decision = 'granted';
  } else {
    const cardMs = Math.min(APPROVAL_TIMEOUT_MS, Math.max(LASTING_CARD_MIN_MS, left() - runMs));
    const outcome = await deps.requestApproval(
      {
        capability: LASTING_CAPABILITY,
        title: card.title,
        // A sudo card shows the resolved argv, so the card's own detail line matches it.
        detail: card.consequence.command ?? call.command,
        consequence: card.consequence,
        ...(card.grant ? { alwaysDescription: card.grant.description } : {}),
      },
      cardMs
    );
    if (outcome === 'deny') {
      audit('denied');
      return text(NOT_NOW_TEXT, true);
    }
    if (outcome === 'timeout') {
      audit('timeout');
      return text(`Nobody answered the card in ${APP_NAME} within ${Math.round(cardMs / 1000)} s, so nothing was done.`, true);
    }
    if (outcome === 'stopped') {
      audit('denied', { outcome: 'stopped' });
      return text(DECLINED_TEXT.stopped, true);
    }
    if (outcome === 'always' && card.grant) deps.addGrant(LASTING_CAPABILITY, card.grant.resource);
    decision = outcome === 'always' && card.grant ? 'always' : 'allowed';
  }

  if (card.consequence.handBack) {
    audit(decision, { outcome: 'handed back' });
    return text(HAND_BACK_TEXT, true);
  }
  // A late answer leaves the run less than its own limit; it stops when the call's budget runs out.
  const ranMs = Math.max(1000, Math.min(runMs, left()));
  const done = await run(ranMs);
  if ('skipped' in done) {
    const { decision: skippedDecision, ...extra } = done.skipped.audit;
    audit(skippedDecision ?? decision, extra);
    return text(done.skipped.text, true);
  }
  const { result, writes, system } = done;
  audit(decision, {
    ...pathsAudit(writes),
    outcome: runAudit(result),
    ...(system ? { runner: 'system' as const, ...(system.elevated ? { elevated: true as const } : {}) } : {}),
  });
  const body = hostRunResultText(result, Math.round(ranMs / 1000), null, deps.hostRun.platform);
  return text(system?.stopped ? `${STOPPED_RUN_NOTE}\n${body}` : body, result.exitCode !== 0);
}

/**
 * Reads run as in phase 1, and a call whose writes Boundary can predict and keep originals of runs
 * under a profile that allows exactly those writes (ADR 0077 §2, §3), both without asking. A change
 * that can't be undone asks with a consequence card first (§4). Paths in the deny lists, and on
 * Linux a delete the sandbox can't limit, are refused. The audit holds the command, never its output.
 */
async function hostRun(args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  const tool = 'host_run';
  const parsed = parseHostRunArgs(args, deps.hostRun.home());
  if ('error' in parsed) return invalid(tool, { arguments: Object.keys(args) }, parsed.error, deps);
  const { command, cwd, timeoutS } = parsed.value;
  const read = { command, cwd };
  const call: HostRunCall = { tool, command, cwd, timeoutS, read, startedAt: deps.now() };
  const timeoutMs = timeoutS * 1000;

  const refusal = deps.hostRun.refusal();
  if (refusal) {
    deps.audit({ tool, decision: 'denied', args: read, outcome: refusal });
    return text(refusal, true);
  }
  if (!(await deps.hostRun.isFolder(cwd))) return invalid(tool, read, 'cwd is not a folder on this computer', deps);

  return attempt(deps, tool, read, `${APP_NAME} could not run the command`, async () => {
    const denyPaths = deps.hostRun.denyPaths();
    const prediction = await deps.hostRun.predict(command, cwd, denyPaths);
    const refuseLasting = (reason: RefusedReason): ToolCallResult => {
      const message = lastingRefusal(reason);
      deps.audit({ tool, decision: 'denied', class: 'lasting', args: read, outcome: message });
      return text(message, true);
    };
    /** On Linux, a delete or rename the sandbox can't limit to the files named is refused, card or not. */
    const unlimitable = async (writes: PredictedWrite[]): Promise<boolean> =>
      deps.hostRun.unlimitableWrite ? (await deps.hostRun.unlimitableWrite(writes, denyPaths)) !== null : false;
    /** Do it on a change Boundary can name: its predicted writes, nothing kept. */
    const runWrites = (writes: PredictedWrite[]) => async (ms: number) => ({
      result: await deps.hostRun.run({ command, cwd, timeoutMs: ms, writes }, denyPaths),
      writes,
    });

    /** Runs a classified system run once the person said Do it; Stop aborts the signal the runner gets. */
    const runSystemCase = (system: SystemRun, runCwd: string) => async (ms: number): Promise<LastingRun> => {
      const auditBase = { runner: 'system' as const, ...(system.elevated ? { elevated: true as const } : {}) };
      const skip = (text: string, outcome: string, decision?: AuditEntry['decision']) => ({
        skipped: { text, audit: { ...auditBase, outcome, decision } },
      });
      // A launchd plist in the user's own folder can be rewritten while the card is up.
      // This covers `sudo launchctl bootstrap` too, which has `action: 'sudo'` with `plist` set.
      if (system.plist) {
        const again = await deps.hostRun.classifySystem(command, cwd);
        const same =
          again?.action === system.action &&
          again.elevated === system.elevated &&
          again.argv.join('\0') === system.argv.join('\0') &&
          again.plist?.label === system.plist.label &&
          JSON.stringify(again.plist.program) === JSON.stringify(system.plist.program);
        if (!same) return skip(PLIST_CHANGED_TEXT, 'file changed since the card', 'error');
      }
      const controller = new AbortController();
      const stop = deps.watchTurnStop();
      const unhook = stop.onStop(() => controller.abort());
      let result: SystemRunResult;
      try {
        result = await deps.hostRun.runSystem({
          run: system,
          cwd: runCwd,
          timeoutMs: ms,
          budgetEndsAt: call.startedAt + HOST_CALL_BUDGET_MS,
          signal: controller.signal,
        });
      } finally {
        unhook();
        stop.end();
      }
      if (result.auth === 'cancelled') return skip(CANCELLED_AT_PASSWORD_TEXT, 'cancelled at password', 'denied');
      if (result.auth === 'dialog-timeout') return skip(PASSWORD_DIALOG_TIMEOUT_TEXT, 'password dialog timed out', 'timeout');
      if (result.auth === 'failed') {
        // Stop during the dialog makes the runner report a failure: that is the user stopping, not a fault.
        // No frame came back, so the dialog was open or the run was killed: only an elevated run
        // can have started, and the runner can't say which.
        if (controller.signal.aborted) return skip(system.elevated ? STOPPED_ELEVATED_TEXT : DECLINED_TEXT.stopped, 'stopped', 'denied');
        return skip(SYSTEM_DID_NOT_RUN_TEXT, 'did not run', 'error');
      }
      return { result, writes: [], system: { elevated: result.elevated, stopped: controller.signal.aborted } };
    };

    if (prediction.kind === 'lasting') {
      if (prediction.reason === 'denied-path') return refuseLasting('denied-path');
      if (prediction.reason === 'other-user' || prediction.reason === 'blocked-program') {
        // The commands that used to be handed back may now run after a card (macOS only; root runs
        // only once the live gates passed).
        const system = deps.hostRun.platform === 'darwin' ? await deps.hostRun.classifySystem(command, cwd) : null;
        if (system && (!system.elevated || deps.hostRun.elevatedRuns)) {
          // The root wrapper changes into this folder as root: the card names its real path and
          // that same path is what runs. A folder that can't be resolved is handed back.
          const realCwd = system.elevated ? await deps.hostRun.realCwd(cwd) : cwd;
          if (realCwd) {
            return askLasting(
              deps,
              call,
              { reason: 'system-run', run: system, command, ...(system.elevated ? { cwd: realCwd } : {}) },
              runSystemCase(system, realCwd)
            );
          }
        }
        const program = prediction.program ?? command;
        return askLasting(deps, call, { reason: prediction.reason, program, command }, runWrites([]));
      }
      if (prediction.reason === 'startup-item' && prediction.writes) {
        if (await unlimitable(prediction.writes)) return refuseLasting('folder-rights');
        return askLasting(deps, call, { reason: 'startup-item', writes: prediction.writes }, runWrites(prediction.writes));
      }
    }

    // A command the predictor can't read runs read-only, as in phase 1.
    const unreadable = prediction.kind === 'lasting';
    if (prediction.kind === 'read' || unreadable) {
      const result = await deps.hostRun.run({ command, cwd, timeoutMs }, denyPaths);
      deps.audit({
        tool,
        decision: 'allowed',
        class: 'read',
        ...(unreadable ? { predicted: 'unreadable' as const } : {}),
        args: read,
        outcome: runAudit(result),
      });
      return text(hostRunResultText(result, timeoutS, null, deps.hostRun.platform), result.exitCode !== 0);
    }

    if (prediction.kind !== 'change') throw new Error('unreachable prediction');
    const { writes } = prediction;
    if (await unlimitable(writes)) return refuseLasting('folder-rights');
    const changes = deps.changes;
    const id = changes.newId();
    const now = deps.now();
    const owner = changes.claim({ command, cwd }, now);
    const kept = await changes.restore.keep(id, writes);
    if (kept.ok === false) return askLasting(deps, call, { reason: kept.reason, writes }, runWrites(writes));
    try {
      await changes.begin({
        id,
        at: new Date(now).toISOString(),
        command,
        cwd,
        tool: 'host_run',
        sessionId: owner?.sessionId ?? null,
        turnKey: owner?.turnKey ?? null,
        kept: kept.kept,
      });
    } catch (err) {
      await changes.discard(id).catch((): void => undefined);
      throw err;
    }
    let result: HostRunResult;
    try {
      result = await deps.hostRun.run({ command, cwd, timeoutMs, writes }, denyPaths);
    } catch (err) {
      // It never ran, so nothing changed: forget the entry and its originals.
      await changes.discard(id).catch((): void => undefined);
      throw err;
    }
    // A non-zero exit can still have changed files, so the entry is finished either way. If it
    // can't be finished it has no Undo until the next start-up recovers it. `tool.start` and this
    // call travel on separate sockets, so a turn not claimed before the run gets one more try.
    const late = owner ? undefined : (changes.claim({ command, cwd }, deps.now()) ?? undefined);
    await changes.finish(id, late).catch((): void => undefined);
    deps.audit({
      tool,
      decision: 'allowed',
      class: 'change',
      entryId: id,
      ...pathsAudit(writes),
      args: read,
      outcome: runAudit(result),
    });
    return text(hostRunResultText(result, timeoutS, kept.kept.length, deps.hostRun.platform), result.exitCode !== 0);
  });
}

// ---------------------------------------------------------------------------- dispatch

/** Never rejects: Hermes gets an error result, so its request isn't left open. */
export async function executeHostTool(
  name: string,
  args: Record<string, unknown>,
  deps: HostToolDeps
): Promise<ToolCallResult> {
  try {
    return await dispatchHostTool(name, args, deps);
  } catch (err) {
    const message = errorText(err);
    deps.audit({ tool: name, decision: 'error', args: {}, outcome: message });
    return text(`${APP_NAME} couldn't run ${name}: ${message}`, true);
  }
}

/** One handler per catalog tool; the type fails to compile if the two lists differ. */
const HANDLERS: Record<HostToolName, (args: Record<string, unknown>, deps: HostToolDeps) => Promise<ToolCallResult>> = {
  desktop_notification: desktopNotification,
  open_url: openUrl,
  clipboard_write: clipboardWrite,
  clipboard_read: clipboardRead,
  pick_files: pickFiles,
  read_file: readFile,
  write_file: writeFile,
  offer_setup: offerSetup,
  report_signup_step: reportSignupStep,
  propose_plan: proposePlan,
  finish_step: finishStep,
  get_app_status: getAppStatus,
  get_recent_problems: getRecentProblems,
  host_run: hostRun,
};

function dispatchHostTool(name: string, args: Record<string, unknown>, deps: HostToolDeps): Promise<ToolCallResult> {
  if (isHostToolName(name)) return HANDLERS[name](args, deps);
  // The MCP layer refuses names outside the catalog first; this covers direct callers.
  deps.audit({ tool: name, decision: 'invalid', args: {}, outcome: 'unknown tool' });
  return Promise.resolve(text(`Unknown tool: ${name}`, true));
}
