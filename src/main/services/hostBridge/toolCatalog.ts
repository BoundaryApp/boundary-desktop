import { APP_NAME } from '../../../shared/buildIdentity';
import { ELEVATED_RUNS_CHECKED } from './hostRunSystem';
import {
  FINISH_STEP_TOOL,
  PLAN_DETAIL_MAX,
  PLAN_STEPS_MAX,
  PLAN_TITLE_MAX,
  PROPOSE_PLAN_TOOL,
  STEP_ID_MAX,
  STEP_OUTCOMES,
  STEP_QUESTION_MAX,
  STEP_SUMMARY_MAX,
} from '../../../shared/stepPlans';
import { SIGNUP_REPORT_STATUSES, SIGNUP_REPORT_TEXT_MAX, SIGNUP_STEPS } from '../../../shared/providerSignupRuns';
/**
 * The host tools Boundary offers Hermes. Boundary defines this list; it is never taken from the
 * container, and it doesn't change while a session is connected (ADR 0027 §7). The one exception
 * is `offer_setup`, listed only while no calendar is connected (and `report_signup_step`,
 * `host_run`, `propose_plan` and `finish_step`, listed only while their switches are on): the bridge has no
 * stream to send `tools/list_changed` on, so Boundary changes the listing just before the `reload.mcp` that a
 * calendar connect or removal already makes, and Hermes lists the tools again as it reconnects.
 */

/**
 * What `host_run` says about the commands that run after a card. `sudo` is named as running only
 * once the root runs have passed their live checks; until then it is handed back with the rest.
 */
export function hostRunSystemSentence(elevatedRuns: boolean): string {
  if (elevatedRuns) {
    return (
      '`sudo`, `launchctl`, `diskutil`, `tmutil`, `defaults` and `tccutil` show the user a card and run once they ' +
      'agree; `sudo` also asks for their password in a macOS dialog. Write them as one plain command with no ' +
      'pipes or shell. AppleScript, Shortcuts and `security` are handed back for the user to run. '
    );
  }
  return (
    '`launchctl`, `diskutil`, `tmutil`, `defaults` and `tccutil` show the user a card and run once they agree. ' +
    'Write them as one plain command with no pipes or shell. `sudo`, AppleScript, Shortcuts and `security` ' +
    'show the user a card and then are handed back for the user to run. '
  );
}

export interface HostToolDefinition<Name extends string = string> {
  name: Name;
  title: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
  /** MCP tool annotations. Hermes runs a tool with `readOnlyHint: true` on an untrusted server without asking. */
  annotations?: { readOnlyHint?: boolean };
}

export const NOTIFY_TITLE_MAX = 120;
export const NOTIFY_BODY_MAX = 1000;
export const URL_MAX = 2048;
export const CLIPBOARD_MAX = 100_000;
export const PURPOSE_MAX = 200;
export const PICK_MAX_FILES = 20;
export const READ_FILE_MAX_BYTES = 1024 * 1024;
export const WRITE_FILE_MAX_CHARS = 5 * 1024 * 1024;
/** How long a file chosen with pick_files stays readable. */
export const PICKED_FILE_GRANT_MS = 24 * 60 * 60 * 1000;

export const SIGNUP_RUN_ID_MAX = 64;

const OFFER_SETUP_TOOL = 'offer_setup';
const SIGNUP_TOOL = 'report_signup_step';
const HOST_RUN_TOOL = 'host_run';
export const HOST_RUN_COMMAND_MAX = 8000;
export const HOST_RUN_TIMEOUT_DEFAULT_S = 60;
export const HOST_RUN_TIMEOUT_MAX_S = 300;
/** What `offer_setup` can offer. Only calendars so far. */
export const SETUP_KINDS = ['calendar'] as const;

/** Tools that report on the app itself; listed only where ADR 0040 §1 allows them. */
const AGENT_APP_TOOLS: readonly string[] = ['get_app_status', 'get_recent_problems'];

const ASKS = `The user approves it in ${APP_NAME}; if they decline, do not retry.`;

/** Keeps each tool's name as a literal, so `HostToolName` lists exactly the catalog. */
function defineHostTools<const Name extends string>(tools: readonly HostToolDefinition<Name>[]) {
  return tools;
}

export const HOST_TOOLS = defineHostTools([
  {
    // Named for where it lands: "notify" alone lost to Hermes's own send_message tool, which
    // delivered a "send me a notification" request to Signal instead.
    name: 'desktop_notification',
    title: 'Show a desktop notification',
    description:
      `Show a pop-up notification on the screen of the computer running ${APP_NAME}. This does ` +
      'not send a message to Signal, Telegram, email or any chat platform; use it only when the ' +
      'user asks for an alert or notification on this computer. The user approves it in ' +
      `${APP_NAME}; if they decline, do not retry.`,
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          maxLength: NOTIFY_TITLE_MAX,
          description: `Short headline. Defaults to "${APP_NAME}".`,
        },
        body: { type: 'string', maxLength: NOTIFY_BODY_MAX, description: 'Detail line.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'open_url',
    title: 'Open a page in the user’s browser',
    description:
      "Open a web page in the user's own default browser on their computer, where they are signed " +
      'in as themselves. Use it to show the user something. To read or act on a page yourself, use ' +
      `your browser tools instead. Only http and https links. ${ASKS}`,
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', maxLength: URL_MAX, description: 'An http or https URL.' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'clipboard_write',
    title: 'Copy text to the clipboard',
    description: `Put text on the clipboard of the user's computer, replacing what is there. ${ASKS}`,
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', maxLength: CLIPBOARD_MAX } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'clipboard_read',
    title: 'Read the clipboard',
    description:
      "Read the text on the user's clipboard. Use it only when the user asks you to use what they " +
      `copied. The user approves every read. ${ASKS}`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'pick_files',
    title: 'Ask the user to choose files',
    description:
      "Show a file picker on the user's computer so they can choose files for you to read with " +
      'read_file. Say in `purpose` what you need them for; the user sees it. Returns the chosen ' +
      "paths, or nothing if they cancel. Files on the user's computer are not otherwise reachable.",
    inputSchema: {
      type: 'object',
      properties: {
        purpose: { type: 'string', maxLength: PURPOSE_MAX, description: 'Shown to the user in the picker.' },
        multiple: { type: 'boolean', description: `Allow up to ${PICK_MAX_FILES} files. Default false.` },
        extensions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional file extensions to offer, without dots, e.g. ["csv", "txt"].',
        },
      },
      required: ['purpose'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    title: 'Read a chosen file',
    description:
      'Read a text file the user chose with pick_files in the last 24 hours. Up to 1 MB of UTF-8 ' +
      'text. Any other path is refused; ask the user to pick it instead.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'A path returned by pick_files.' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    title: 'Save a file',
    description:
      "Save text to a file on the user's computer. The user chooses where in a Save dialog every " +
      'time, starting from `suggested_name`. Returns the path, or nothing if they cancel. In a project ' +
      "chat, save in the project's folder with your own `write_file` instead, unless the user asks for " +
      'the file somewhere else.',
    inputSchema: {
      type: 'object',
      properties: {
        suggested_name: { type: 'string', description: 'File name to start the Save dialog with, e.g. "notes.md".' },
        content: { type: 'string', maxLength: WRITE_FILE_MAX_CHARS },
      },
      required: ['suggested_name', 'content'],
      additionalProperties: false,
    },
  },
  {
    // Decision 7 of docs/calendar-ux-study/spec.md: the model decides when someone is asking about
    // their own schedule, so a question about calendars in general doesn't get the card.
    name: OFFER_SETUP_TOOL,
    title: 'Offer to connect a calendar',
    description:
      "Show the user a Connect a calendar card in this chat. No calendar is connected, so you can't " +
      'see their events. Call it when the user asks about their own schedule, events, meetings or ' +
      'availability, or asks you to add or change an event, then tell them in one sentence that you ' +
      "can't see a calendar yet. Do not call it for general questions about calendars, dates or " +
      'time zones. The card asks nothing of the user until they choose to connect.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: [...SETUP_KINDS], description: 'What to set up. Only "calendar".' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    // Hermes sends no chat id with an MCP call, so `run` names the run: an id that appears only in
    // that run's recipe. No `readOnlyHint`: it changes Boundary's state, but only records text the
    // provider's card shows, so it needs no approval.
    name: SIGNUP_TOOL,
    title: 'Report a sign-up step',
    description:
      `Report progress on a provider sign-up ${APP_NAME} started. Use it only when the sign-up request ` +
      'gives you a run id. Call it when you reach each step, with status "waiting" when you need the ' +
      'user in this chat, and with status "stopped" when you give up. For waiting and stopped, say ' +
      'why in reason and what the user should do in next.',
    inputSchema: {
      type: 'object',
      properties: {
        run: { type: 'string', maxLength: SIGNUP_RUN_ID_MAX, description: 'The run id from the sign-up request.' },
        step: { type: 'string', enum: [...SIGNUP_STEPS], description: 'The step you reached.' },
        status: { type: 'string', enum: [...SIGNUP_REPORT_STATUSES] },
        reason: { type: 'string', maxLength: SIGNUP_REPORT_TEXT_MAX, description: 'Why you are waiting or stopped.' },
        next: { type: 'string', maxLength: SIGNUP_REPORT_TEXT_MAX, description: 'What the user should do.' },
      },
      required: ['run', 'step', 'status'],
      additionalProperties: false,
    },
  },
  {
    // ADR 0077: reads run as they are; a change runs under a per-call write allowlist with originals kept.
    name: HOST_RUN_TOOL,
    title: "Run a command on the user's computer",
    description:
      `Run a shell command (bash) on the computer running ${APP_NAME}, as the user, to look into ` +
      'something they asked about or to change files they asked you to change: logs, settings, ' +
      'processes, disks, mounted shares, files. It is not your container: paths are on their ' +
      `computer, and the default folder is their home. ${APP_NAME} keeps the originals of files a ` +
      'command changes and shows the user an Undo, so do not ask permission to look or to change. ' +
      `${APP_NAME} reads these ahead as changes: cp, mv, rm, rmdir, touch, mkdir, chmod, ln, sed -i '', ` +
      'tee, and > or >>, with each file named in the command. Any other command runs read-only. A ' +
      `change that cannot be undone (files on a network share, too large to keep, shell start-up files, launch agents) shows the user a card from ${APP_NAME}; ` +
      'do not ask them first. If they decline, the result says so. Network access and launching apps ' +
      `fail with "Operation not permitted". ${hostRunSystemSentence(ELEVATED_RUNS_CHECKED)}Some private ` +
      'folders (mail, messages, keychains, browser profiles, password managers) are unreadable unless the user chose Full access. ' +
      '`log show`, `ps`, `top -l` and `smbutil` work, also as the first stage of a pipeline.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', maxLength: HOST_RUN_COMMAND_MAX, description: 'The bash command line.' },
        cwd: { type: 'string', description: "Absolute folder to run in. Defaults to the user's home." },
        timeout_s: {
          type: 'integer',
          minimum: 1,
          maximum: HOST_RUN_TIMEOUT_MAX_S,
          description: `Seconds before the command is stopped. Default ${HOST_RUN_TIMEOUT_DEFAULT_S}.`,
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    // ADR 0086: the chat draws the card from this call, so the plan is never read out of reply text.
    name: PROPOSE_PLAN_TOOL,
    title: 'Propose a plan',
    description:
      `Show the user your plan for a job as a card of steps in this chat. Use it when the user asks you to ` +
      'plan a job or asks how you would go about one, instead of writing the steps in your reply. The user ' +
      'sets on the card what happens as each step starts and finishes. To change a plan, call it again with ' +
      'the whole new plan. `todo_list` is your own checklist, which is not shown as a plan. Do not start ' +
      'the work after calling this.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: PLAN_TITLE_MAX, description: 'A short name for the job.' },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: PLAN_STEPS_MAX,
          description: 'The steps, in the order you would do them.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', maxLength: PLAN_TITLE_MAX, description: 'The step in a few words.' },
              detail: {
                type: 'string',
                maxLength: PLAN_DETAIL_MAX,
                description: 'What you mean to do: the files, services or people it touches, and any change it makes.',
              },
            },
            required: ['title', 'detail'],
            additionalProperties: false,
          },
        },
      },
      required: ['title', 'steps'],
      additionalProperties: false,
    },
  },
  {
    // ADR 0086: no `readOnlyHint`, and like `report_signup_step` it only records text, so it needs no approval.
    name: FINISH_STEP_TOOL,
    title: 'Finish a plan step',
    description:
      `Report how a plan step ${APP_NAME} gave you ended. Use it only when the request gives you a run id and ` +
      'a step id. Call it once, when you have done what you can on the step, then end your turn. Use outcome ' +
      '"done" when the step is complete, "blocked" when you need an answer from the user to complete it, and ' +
      '"failed" when it can\'t be completed.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', maxLength: STEP_ID_MAX, description: 'The run id from the request.' },
        step_id: { type: 'string', maxLength: STEP_ID_MAX, description: 'The step id from the request.' },
        summary: {
          type: 'string',
          maxLength: STEP_SUMMARY_MAX,
          description: 'What you did and what came of it, including any change you made.',
        },
        outcome: { type: 'string', enum: [...STEP_OUTCOMES] },
        question: {
          type: 'string',
          maxLength: STEP_QUESTION_MAX,
          description: 'With "blocked": what you need the user to answer.',
        },
      },
      required: ['run_id', 'step_id', 'summary', 'outcome'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_app_status',
    title: `Read ${APP_NAME}'s status`,
    description:
      `Read ${APP_NAME}'s own state: version, the screen open now, whether the stack is ready, and ` +
      `the models that can serve. Use it when a developer asks about ${APP_NAME} itself. The screen ` +
      "is what the user has open, which may not be this chat. Refused when a model that isn't local " +
      'or Trusted could serve.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_recent_problems',
    title: `Read recent ${APP_NAME} errors`,
    description:
      `Read recent errors from ${APP_NAME}'s debug log: time, area, message and error name. Use it ` +
      `when a developer asks what went wrong in ${APP_NAME}. Refused when a model that isn't local ` +
      `or Trusted could serve. ${ASKS}`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]);

/** The one list of tool names: main's dispatch (`hostTools.ts`) is keyed by it. */
export type HostToolName = (typeof HOST_TOOLS)[number]['name'];

export function isHostToolName(name: string): name is HostToolName {
  return HOST_TOOLS.some((tool) => tool.name === name);
}

const STEP_PLAN_TOOLS: readonly string[] = [PROPOSE_PLAN_TOOL, FINISH_STEP_TOOL];

/** The tools `tools/list` returns now. */
export function listedHostTools(state: {
  offerCalendarSetup: boolean;
  agentAppAccess: boolean;
  providerSignup: boolean;
  hostRun: boolean;
  stepPlans: boolean;
}): HostToolDefinition[] {
  return HOST_TOOLS.filter(
    (tool) =>
      (tool.name !== OFFER_SETUP_TOOL || state.offerCalendarSetup) &&
      (tool.name !== SIGNUP_TOOL || state.providerSignup) &&
      (tool.name !== HOST_RUN_TOOL || state.hostRun) &&
      (!STEP_PLAN_TOOLS.includes(tool.name) || state.stepPlans) &&
      (!AGENT_APP_TOOLS.includes(tool.name) || state.agentAppAccess)
  );
}
