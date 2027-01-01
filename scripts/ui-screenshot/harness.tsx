/**
 * The chat screen as a new visitor would see it, from made-up data, for shoot.mjs. Every name,
 * folder and message below is invented. `?theme=light` picks the light palette. The agent window
 * check (`scripts/agent-window/check.mjs`) opens the agent window over `?view=circles` here.
 *
 * The images are published, so the harness shows only what the public repository ships. The
 * built-in agent takes its name from the app, and nothing here names a private experiment.
 */
import '@boundaryapp/ui/fonts.css';
// Before the components, as the app loads its stylesheet.
import './harness.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import type { ProjectAgentMembership } from '../../src/shared/projectAgents';
import type { ListedModel } from '../../src/shared/types/onboarding';
import { DEFAULT_POOL_SETTINGS } from '../../src/shared/types/confidential';
import type { ConfidentialState } from '../../src/shared/types/confidentialState';
import type { StagedSkillWrite } from '../../src/shared/skillWrites';
import type { AddonCatalogEntry, AddonListing, BitwardenOverview } from '../../src/shared/types/addons';
import type { AssistantStackStatus } from '../../src/shared/types/assistantStack';
import type {
  CircleChannel,
  CircleMessage,
  CircleReaction,
  SharedServicesView,
  DirectConversation,
  DirectMessage,
} from '@boundary/circles/shared';
import type { HermesChatMessage, HermesChatThreadSummary, HermesRunningTurn } from '../../src/shared/types/hermesChat';
import type { CodingProgressEvent } from '../../src/shared/types/codingProgress';
import type { PlanProposal, PlanView } from '../../src/shared/stepPlans';
import { type AgentProfile, BUILTIN_ASSISTANT_SLUG } from '../../src/shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../src/shared/types/hermesChannelTypes';
import type {
  HermesProjectRecord,
  HermesProjectRemoveInspect,
} from '../../src/shared/types/hermesProjectTypes';
import { BUILTIN_AGENT_FALLBACK } from '../../src/shared/hermesAgentIdentity';
import { circleMember, circleSnapshot, runningCircles } from '../../src/renderer/__tests__/circleFixtures';
import { ProductReadyShell } from '../../src/renderer/product/ProductReadyShell';
import type { ProductDestination } from '../../src/renderer/product/destinations';
import { LAST_LINE, NOW } from '../lib/harnessConstants.mjs';

const params = new URLSearchParams(window.location.search);
document.documentElement.dataset.theme = params.get('theme') === 'light' ? 'light' : 'dark';

const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const agoSeconds = (minutes: number) => Math.round((NOW - minutes * 60_000) / 1000);

const agents: AgentProfile[] = [
  { ...BUILTIN_AGENT_FALLBACK, createdAt: ago(60 * 24 * 30) },
  { slug: 'researcher', displayName: 'Researcher', handle: 'Researcher', role: 'Reads widely and cites sources.', builtIn: false, createdAt: ago(60 * 24 * 12) },
  { slug: 'editor', displayName: 'Editor', handle: 'Editor', role: 'Tightens drafts.', builtIn: false, createdAt: ago(60 * 24 * 10) },
];

const project = (id: string, name: string, minutes: number): HermesProjectRecord => ({
  id,
  name,
  slug: id,
  hostPath: `/Users/ada/Documents/${name}`,
  containerPath: `/workspace/${id}`,
  kind: 'host-folder',
  inference: { mode: 'inherit' },
  codingEnabled: true,
  createdAt: ago(minutes),
  updatedAt: ago(minutes),
});
/** `?members=1`: Editor has been added to Community Garden and Researcher hasn't. */
const membersShown = params.get('members') === '1';
const projectAgents: ProjectAgentMembership = { since: ago(60 * 24 * 30), byProject: { garden: ['editor'] }, newAgents: [] };
const projects = [project('garden', 'Community Garden', 60 * 24 * 20), project('thesis', 'Thesis', 60 * 24 * 40)];

const OPEN_CHAT = 'chat-rota';
const chat = (id: string, title: string, minutes: number, projectId: string | null): HermesChatThreadSummary => ({
  id,
  title,
  kind: 'hermes',
  agentSlug: BUILTIN_ASSISTANT_SLUG,
  source: 'boundary',
  projectId,
  createdAt: ago(minutes + 30),
  updatedAt: ago(minutes),
});
/**
 * `?chat=dm-builtin` opens a direct chat with the built-in agent, for the Agent tab scene. Only
 * that scene lists it, so the other shots keep their rail.
 */
const BUILTIN_DM = 'dm-builtin';
const builtinDmShown = params.get('chat') === BUILTIN_DM;
/**
 * Chats that open only for their own scene: `?turn=coding` has a coding task running, `?turn=held`
 * a message waiting for the local model, and `?plan=1` a step plan part way through its run.
 */
const FORM_CHAT = 'chat-form';
const SOIL_CHAT = 'chat-soil';
const OPEN_DAY_CHAT = 'chat-open-day';
const codingShown = params.get('turn') === 'coding';
const heldShown = params.get('turn') === 'held';
const planShown = params.get('plan') === '1';
const threads: HermesChatThreadSummary[] = [
  ...(codingShown ? [chat(FORM_CHAT, 'Fix the volunteer sign-up form', 1, 'garden')] : []),
  ...(planShown ? [chat(OPEN_DAY_CHAT, 'Plan the open day', 1, 'garden')] : []),
  ...(builtinDmShown
    ? [{ ...chat(BUILTIN_DM, BUILTIN_AGENT_FALLBACK.displayName, 2, 'garden'), kind: 'dm' as const }]
    : []),
  chat(OPEN_CHAT, 'Plan the watering rota', 4, 'garden'),
  chat('chat-grant', 'Draft the seed grant letter', 90, 'garden'),
  chat(SOIL_CHAT, 'Compare soil test results', heldShown ? 1 : 60 * 26, 'garden'),
  chat('chat-lit', 'Summarise the reading list', 60 * 50, 'thesis'),
  chat('chat-trip', 'Weekend trip packing list', 60 * 72, null),
  { ...chat('dm-researcher', 'Researcher', 60 * 3, 'garden'), kind: 'dm', agentSlug: 'researcher' },
  { ...chat('dm-editor', 'Editor', 60 * 30, 'garden'), kind: 'dm', agentSlug: 'editor' },
];

const channels: ChannelRecord[] = [
  {
    id: 'ch-volunteers',
    slug: 'volunteers',
    title: 'volunteers',
    sessionId: 'room-volunteers',
    memberSlugs: [BUILTIN_ASSISTANT_SLUG, 'researcher', 'editor'],
    createdAt: ago(60 * 24 * 5),
    updatedAt: ago(60 * 2),
    projectId: 'garden',
  },
];

const QUESTION =
  'Can you set up a watering rota for the garden? Eight volunteers, beds A to D, and nobody should water two days in a row.';
const REPLY = [
  "Here's a two-week rota. Each volunteer waters every fourth day, so nobody has back-to-back shifts, and each bed gets two people a week.",
  '',
  '| Day | Beds A + B | Beds C + D |',
  '| --- | --- | --- |',
  '| Mon | Priya | Tomás |',
  '| Tue | Jun | Amara |',
  '| Wed | Eli | Sofia |',
  '| Thu | Noor | Ben |',
  '',
  'The second week shifts everyone by one row, so the beds rotate too. I saved it to `rota.md` in the project folder.',
  '',
  LAST_LINE,
].join('\n');
const ROTA_PATH = '/workspace/garden/rota.md';

/**
 * `?scene=demo` opens the chat empty, for shoot.mjs to type QUESTION and send it; the turn
 * below then plays on the page's timers. Otherwise the chat opens with the finished exchange.
 */
const demo = params.get('scene') === 'demo';
(window as unknown as { uiShotQuestion: string }).uiShotQuestion = QUESTION;
/**
 * `?reach=1` answers what Settings and the Get started list read about an agent's reach: one saved
 * login, one always-allowed grant, its browser and no calendar. It includes `?access=1`.
 */
const reachShown = params.get('reach') === '1';
/** `?desktop=1` turns the desktop agent button on, and `?access=1` commands on this computer. */
const desktopShown = params.get('desktop') === '1';
const hostAccess = reachShown || params.get('access') === '1';

const history: HermesChatMessage[] = demo
  ? []
  : [
      { role: 'user', content: QUESTION, timestamp: agoSeconds(6) },
      { role: 'assistant', agentSlug: BUILTIN_ASSISTANT_SLUG, timestamp: agoSeconds(5), toolCount: 1, files: [ROTA_PATH], content: REPLY },
    ];

/**
 * The grant letter chat, for the writing check scene (ADR 0059), which opens it with
 * `?chat=chat-grant`. The draft is written to trip the check's rules; the chat keeps the
 * council letter voice.
 */
const GRANT_CHAT = 'chat-grant';
const GRANT_QUESTION = 'Draft a short letter to the council’s grants committee asking for £1,200 for seeds and tools.';
const GRANT_REPLY = [
  'Dear Grants Committee,',
  '',
  'I am writing to request £1,200 for seeds and tools for the Community Garden’s coming season. The garden is a testament to what neighbours can do together — a vibrant hub nestled between the school and Hill Street.',
  '',
  'Last year, eight volunteers tended four beds and gave 300 kg of vegetables to the food bank. This year we would like to add two beds for the primary school next door, so that children can plant, water and harvest their own crops.',
  '',
  'Green spaces play a pivotal role in fostering wellbeing, connection and resilience. Your support would help us delve deeper into this work and unlock the garden’s full potential.',
  '',
  'Ultimately, together we can grow something truly special for the whole community.',
  '',
  'Ada, for the Community Garden',
].join('\n');
const grantHistory: HermesChatMessage[] = [
  { role: 'user', content: GRANT_QUESTION, timestamp: agoSeconds(92) },
  { role: 'assistant', agentSlug: BUILTIN_ASSISTANT_SLUG, timestamp: agoSeconds(90), content: GRANT_REPLY },
];

/** The turn that `?turn=coding` follows. */
const CODING_TURN = { requestId: 'r-coding', sessionId: FORM_CHAT };
const CODING_TOOL = 'tool-coding';
const minutesAgo = (minutes: number) => NOW - minutes * 60_000;
const codingTask: CodingProgressEvent = {
  ...CODING_TURN,
  taskId: 'task-1',
  toolId: CODING_TOOL,
  startedAt: minutesAgo(3.4),
  lastActivityAt: NOW - 4_000,
  state: 'working',
  step: { tool: 'bash', detail: 'npm test -- signup-form' },
  stepRunning: true,
  output: [
    'The form drops the phone number because the field is named "tel" and the handler reads "phone".',
    '',
    'I renamed the field in signup-form.html and added a test that submits a number and reads it back.',
    '',
    'Running the tests now.',
  ].join('\n'),
  openCodeSessionId: 'ses_sample',
};

const runningTurn = (requestId: string, chatId: string, minutes: number): HermesRunningTurn => ({
  requestId,
  sessionIds: [chatId],
  agentSlug: BUILTIN_ASSISTANT_SLUG,
  startedAt: ago(minutes),
});
const runningTurns: HermesRunningTurn[] = codingShown
  ? [runningTurn(CODING_TURN.requestId, FORM_CHAT, 4)]
  : heldShown
    ? [
        runningTurn('r-rota', OPEN_CHAT, 2),
        {
          ...runningTurn('r-soil', SOIL_CHAT, 1),
          admission: 'held',
          held: { waitingFor: 'server', position: 1, ahead: 1, limit: 1, runningSessionIds: [OPEN_CHAT] },
        },
      ]
    : [];

const openDayPlan: PlanProposal = {
  title: 'Garden open day',
  steps: [
    { title: 'Pick a date', detail: 'Check the watering rota and the school calendar for a free Saturday in May.' },
    { title: 'Write the invitation', detail: 'One page for neighbours and the school, with the date and how to get here.' },
    { title: 'Make the task list', detail: 'Who brings what, and who looks after each bed on the day.' },
  ],
};
const openDayView: PlanView = {
  state: 'ok',
  plan: {
    format: 2,
    title: openDayPlan.title,
    nodes: [
      { type: 'step', id: 's1', ...openDayPlan.steps[0], rules: [] },
      { type: 'step', id: 's2', ...openDayPlan.steps[1], rules: [{ point: 'after_finish', kind: 'show_result' }] },
      { type: 'step', id: 's3', ...openDayPlan.steps[2], rules: [{ point: 'before_start', kind: 'tell_me' }] },
    ],
    run: {
      id: 'openday1',
      status: 'held',
      sessionId: 'chat-open-day-run',
      chatSummary: '',
      steps: {
        s1: { state: 'done', summary: 'Saturday 15 May is free on both calendars.' },
        s2: { state: 'done' },
        s3: { state: 'waiting' },
      },
      hold: {
        id: 'h1',
        stepId: 's2',
        kind: 'after_step',
        nextAttempt: 1,
        text: 'The invitation is in invitation.md. It gives the date, the Hill Street gate and a phone number for questions.',
      },
    },
  },
};

/** What each scene's own chat holds; any other chat opens with the finished exchange. */
const sceneHistory: Record<string, HermesChatMessage[]> = {
  [GRANT_CHAT]: grantHistory,
  ...(codingShown
    ? { [FORM_CHAT]: [{ role: 'user', content: 'The sign-up form on the garden site loses people’s phone numbers. Can you fix it?', timestamp: agoSeconds(4) }] }
    : {}),
  ...(heldShown
    ? { [SOIL_CHAT]: [{ role: 'user', content: 'Which bed needs lime most, going by last week’s results?', timestamp: agoSeconds(1) }] }
    : {}),
  ...(planShown
    ? {
        [OPEN_DAY_CHAT]: [
          { role: 'user', content: 'Plan an open day for the garden this spring.', timestamp: agoSeconds(9) },
          {
            role: 'assistant',
            agentSlug: BUILTIN_ASSISTANT_SLUG,
            timestamp: agoSeconds(8),
            content: 'Here’s a plan in three steps.',
            plansProposed: [{ callId: 'plan-1', proposal: openDayPlan }],
          },
        ],
      }
    : {}),
};
const openChat = codingShown
  ? FORM_CHAT
  : heldShown
    ? SOIL_CHAT
    : planShown
      ? OPEN_DAY_CHAT
      : params.get('chat') === GRANT_CHAT
        ? GRANT_CHAT
        : builtinDmShown
          ? BUILTIN_DM
          : OPEN_CHAT;

/** Listeners the app registers through hermesChat.on*, so the demo turn can call them. */
const listeners = new Map<string, Set<(event: unknown) => void>>();
const listen = (name: string) => (callback: (event: unknown) => void) => {
  const set = listeners.get(name) ?? new Set();
  listeners.set(name, set);
  set.add(callback);
  return () => set.delete(callback);
};
const emit = (name: string, event: object) => {
  for (const callback of listeners.get(name) ?? []) callback(event);
};

/**
 * One turn as Hermes reports it: preparing, a write_file tool call, the reply in small
 * chunks, then the end. Times are in ms from the send.
 */
function playTurn(requestId: string): void {
  const base = { requestId, sessionId: OPEN_CHAT };
  const tool = { ...base, toolId: 'tool-1', name: 'write_file', args: { path: ROTA_PATH }, turn: 1, maxTurns: 30 };
  const steps: Array<[number, () => void]> = [
    [100, () => emit('onChatPhase', { ...base, phase: 'preparing' })],
    [900, () => emit('onChatPhase', { ...base, phase: 'tool', toolName: 'write_file', toolTurn: 1, maxTurns: 30 })],
    [900, () => emit('onChatTool', { ...tool, status: 'running' })],
    [1900, () => emit('onChatTool', { ...tool, status: 'done', summary: 'Wrote rota.md', durationSec: 0.4, paths: [ROTA_PATH] })],
    [2000, () => emit('onChatPhase', { ...base, phase: 'generating' })],
  ];
  // Words with their trailing space, about as fast as a local model streams them.
  const words = REPLY.match(/\S+\s*/g) ?? [];
  words.forEach((word, i) => steps.push([2100 + i * 35, () => emit('onChatChunk', { ...base, delta: word })]));
  const end = 2100 + words.length * 35 + 100;
  steps.push([end, () => emit('onChatPhase', { ...base, phase: 'done' })]);
  steps.push([end, () => emit('onChatEnd', { ...base, finishReason: 'stop' })]);
  for (const [at, step] of steps) setTimeout(step, at);
}

// Main repeats a running tool's phase every second, so a chat opened meanwhile picks it up.
if (codingShown) {
  setInterval(() => {
    emit('onChatPhase', { ...CODING_TURN, phase: 'tool', toolName: 'mcp__opencode__coding_wait_for_task', toolTurn: 2, maxTurns: 30 });
    emit('onChatTool', { ...CODING_TURN, toolId: CODING_TOOL, name: 'mcp__opencode__coding_wait_for_task', status: 'running', args: { task_id: 'task-1' }, turn: 2, maxTurns: 30 });
    emit('onCodingProgress', codingTask);
  }, 1000);
}

/** Lets a check send the page an event as main would, such as an approval request. */
(window as unknown as { harnessEmit: typeof emit }).harnessEmit = emit;

/** An on* subscription that never fires, with its unsubscribe. */
const subscribe = (): (() => void) => () => undefined;
const isSubscription = (key: string | symbol) => typeof key === 'string' && /^on[A-Z]/.test(key);
/** Every other bridge call resolves to null and every on* subscription is a no-op. */
const inert = (): unknown =>
  new Proxy<() => undefined>(() => undefined, {
    get: (_target, key): unknown => (isSubscription(key) ? subscribe : inert()),
    apply: () => Promise.resolve(null),
  });
const ok = <T,>(value: T) => () => Promise.resolve(value);
/** A nested namespace (addons.vikunja) that answers these calls and is inert for the rest. */
const withInert = (calls: Record<string, unknown>): unknown =>
  new Proxy(calls, {
    get: (target, name) => {
      if (typeof name === 'string' && name in target) return target[name];
      return isSubscription(name) ? subscribe : inert();
    },
  });

/**
 * A stack that is up, and the add-on store, for the Services scenes (ADR 0059). The add-ons are
 * the real catalogue's names and summaries; the memory, disk and port facts are made up.
 */
const stackPorts = {
  gateway: 8745, apiServer: 8746, dashboard: 8747, webui: 8748, searxng: 8749, lightrag: 8750,
  neo4jHttp: 8751, neo4jBolt: 8752, opencode: 8753, gptResearcher: 8754, n8n: 8755,
  llmProxyAdmin: 8756, twenty: 8757, actual: 8758, bitwarden: 8759, vikunja: 8760,
} as unknown as AssistantStackStatus['ports'];

const stackStatus: AssistantStackStatus = {
  projectName: 'boundary',
  assistantRoot: '/userData/project',
  dataDir: '/userData/project/data',
  overlayPath: null,
  ports: stackPorts,
  isolationMode: 'default-ports',
  apiBaseUrl: 'http://127.0.0.1:8746',
  healthUrl: 'http://127.0.0.1:8746/healthz',
  setupComplete: true,
  ready: true,
  uiServices: [
    { id: 'hermes-webui', title: 'Chat on the web', description: 'The same chats in a browser tab.', portKey: 'webui', path: '/', url: 'http://127.0.0.1:8748/' },
    { id: 'searxng', title: 'Web search', description: 'The search your agents use.', portKey: 'searxng', path: '/', url: 'http://127.0.0.1:8749/' },
    { id: 'gpt-researcher', title: 'Research', description: 'Longer reports with sources.', portKey: 'gptResearcher', path: '/', url: 'http://127.0.0.1:8754/' },
    { id: 'opencode', title: 'Coding', description: 'The coding agent’s own workspace.', portKey: 'opencode', path: '/', url: 'http://127.0.0.1:8753/' },
  ] as AssistantStackStatus['uiServices'],
  addonServices: [],
};

const addonFacts = {
  engineMiB: 12_288,
  usedMiB: 3_200,
  hostMiB: 32_768,
  diskFreeBytes: 180_000_000_000,
  portInUse: false,
  engineResizable: true,
  reservedMiB: 3_000,
};

const fits = (verdict: 'ok' | 'tight') => ({
  verdict,
  memory: verdict,
  disk: 'ok' as const,
  port: 'ok' as const,
  freeMiB: 9_088,
  suggestedEngineMiB: null as number | null,
});

const addon = (
  entry: Partial<AddonCatalogEntry> & Pick<AddonCatalogEntry, 'id' | 'name' | 'summary'>,
  installed: boolean,
  verdict: 'ok' | 'tight' = 'ok'
): AddonListing => ({
  entry: {
    profile: entry.id,
    flags: [],
    services: [entry.id],
    reserveMiB: 512,
    limitMiB: 768,
    downloadBytes: 300_000_000,
    port: null,
    restartsHermes: false,
    account: null,
    ...entry,
  } as AddonCatalogEntry,
  version: '1.0.0',
  installed,
  updatable: entry.id !== 'bitwarden' && entry.id !== 'email',
  offer: null,
  updateUndone: null,
  canRemoveData: true,
  leftover: false,
  stopped: false,
  fit: fits(verdict),
  facts: addonFacts,
});

/**
 * `?addon=vikunja` or `?addon=bitwarden` turns that add-on on, for its page's scene. Without it
 * the store reads as it did when the published store shots were taken. `?addon=vikunja-remote`
 * shows Todo lists used only through a list store on another server (CR 0051 R1).
 */
const addonOn = params.get('addon');
const vikunjaRemoteOnly = addonOn === 'vikunja-remote';
const vikunjaStores = vikunjaRemoteOnly
  ? [{ slug: 'team', local: false, host: 'todos.example.com', access: 'write' }]
  : [];

/**
 * `?history=exported` shows Settings → Chat history after an export finished, for its scene.
 * Without it the harness has no chatHistory API and the section reads as idle.
 */
const historyExported = params.get('history') === 'exported';
/**
 * `?history=review` shows the "Import these chats?" sheet instead: a folder whose agents are
 * Boundary's own, one this install has and one it lacks, offered for creating first.
 */
const historyReview = params.get('history') === 'review';
const reviewState = {
  phase: 'review' as const,
  folder: '/Users/ada/Documents/Boundary history 2026-11-09',
  boundaryFile: 'ok' as const,
  profiles: [
    { profile: 'default', label: BUILTIN_AGENT_FALLBACK.displayName, sessions: 121, here: true, create: null },
    { profile: 'researcher', label: 'Researcher', sessions: 19, here: true, create: null },
    {
      profile: 'gardener',
      label: 'Gardener',
      sessions: 8,
      here: false,
      create: { displayName: 'Gardener', role: 'Plans beds, planting dates and the watering rota.' },
    },
  ],
};
const chatHistory = {
  status: ok({
    unavailable: null,
    state: historyReview ? reviewState : {
      phase: 'exported',
      folder: '/Users/ada/Documents/Boundary history 2026-11-09',
      sessions: 148,
      messages: 3912,
      profiles: [
        { profile: 'default', label: BUILTIN_AGENT_FALLBACK.displayName, sessions: 121, messages: 3307 },
        { profile: 'researcher', label: 'Researcher', sessions: 19, messages: 448 },
        { profile: 'editor', label: 'Editor', sessions: 8, messages: 157 },
      ],
    },
  }),
  onChanged: () => (): void => undefined,
};

const addons: AddonListing[] = [
  addon({ id: 'twenty', name: 'Twenty CRM', summary: 'Contacts, companies and deals that your agents can look up and keep current.', reserveMiB: 2208 }, false, 'tight'),
  addon({ id: 'actual', name: 'Actual Budget', summary: 'Your budgets and accounts, so an agent can answer where the money went.', reserveMiB: 640 }, true),
  addon({ id: 'email', name: 'Email', summary: 'Read and draft mail from an account you connect.', reserveMiB: 512 }, true),
  {
    ...addon({ id: 'vikunja', name: 'Todo lists', summary: 'Lists and tasks an agent can add to, tick off and look back over.', reserveMiB: 512 }, addonOn === 'vikunja'),
    ...(vikunjaRemoteOnly ? { remoteOnly: true, listStores: true } : {}),
  },
  addon({ id: 'n8n', name: 'Automations', summary: 'Flows that run on a schedule or when something happens.', reserveMiB: 768 }, false),
  addon({ id: 'lightrag', name: 'Knowledge base', summary: 'A searchable index of the documents you point it at.', reserveMiB: 1024 }, false),
  ...(addonOn === 'bitwarden'
    ? [addon({ id: 'bitwarden', name: 'Bitwarden', summary: 'Logins your agents can sign in with, without seeing the password.', reserveMiB: 1280 }, true)]
    : []),
];

/** One connected bitwarden.com account, for the Bitwarden page's scene. */
const bitwardenOverview: BitwardenOverview = {
  enabled: true,
  accounts: [
    { slug: 'garden', mode: 'cloud', scope: 'folder:Garden club', unlock: 'stored', state: 'unlocked', error: null, retryAfter: null, file: null, canDisconnect: true },
  ],
  requests: [],
  statusError: null,
  requestsError: null,
  signInBrowser: true,
};

/** A Boundary-made project with two commits only on this Mac, for the Remove project sheet. */
const removeFacts: HermesProjectRemoveInspect = {
  success: true,
  projectId: 'garden',
  name: 'Community Garden',
  kind: 'empty',
  hostPath: '/Users/ada/Documents/Community Garden',
  files: 48,
  bytes: 2_400_000,
  lastChanged: ago(60 * 3),
  isGit: true,
  unpushed: 2,
  onlyStartCommit: false,
  dirtyCount: 0,
  requiresTypedName: true,
};

/** Two calibrated writing voices, for the Settings scene (ADR 0056). Both are invented. */
const writingVoices = [
  {
    id: 'plain-notes',
    name: 'Plain notes',
    status: 'ready' as const,
    pieces: 9,
    words: 4_200,
    createdAt: ago(60 * 24 * 9),
    calibratedAt: ago(60 * 24 * 2),
    sampleHash: 'a1b2c3',
    style: {
      description:
        'Short sentences, no throat-clearing, and the point in the first line. Lists only where the items are genuinely parallel.',
      neverDoes: ['Opens with “Just wanted to…”', 'Uses “leverage” or “utilise”', 'Ends with a summary of what was said'],
      exemplars: ['samples/rota-note.md', 'samples/handover.md'],
      chars: 1_840,
      calibrated: '2026-11-11',
    },
    samplesChanged: false,
    step: null as string | null,
  },
  {
    id: 'letter',
    name: 'Letter to the council',
    status: 'ready' as const,
    pieces: 4,
    words: 2_100,
    createdAt: ago(60 * 24 * 4),
    calibratedAt: ago(60 * 24),
    sampleHash: 'd4e5f6',
    style: {
      description: 'Formal but not stiff: full sentences, one ask per paragraph, and a clear date and reference at the top.',
      neverDoes: ['Uses contractions', 'Asks for more than one thing at a time'],
      exemplars: ['samples/allotment-letter.md'],
      chars: 1_210,
      calibrated: '2026-11-12',
    },
    samplesChanged: false,
    step: null,
  },
];

/**
 * A running Circle with a busy General channel, for the Circle chat scenes (ADR 0059). Members,
 * keys and messages are invented. Format 3, so mentions and replies show.
 */
const ME = 'a'.repeat(64);
const PRIYA = 'b'.repeat(64);
const TOMAS = 'd'.repeat(64);
const JUN = 'e'.repeat(64);
const CIRCLE = 'c'.repeat(64);
const memberNames: Record<string, string> = { [ME]: 'Ada', [PRIYA]: 'Priya', [TOMAS]: 'Tomás', [JUN]: 'Jun' };

/**
 * `?shared=1` has Ada share her Twenty with Garden club (Jun has no access yet) and Priya share
 * a model there, for the Circle's Shared section. Without it the Circle shares nothing.
 */
const sharedShown = params.get('shared') === '1';
const circleState = runningCircles({
  identity: ME,
  circles: [
    circleSnapshot({
      key: CIRCLE,
      name: 'Garden club',
      format: 3,
      members: [
        circleMember({ identity: ME, name: 'Ada', isMe: true, role: 'admin' }),
        circleMember({ identity: PRIYA, name: 'Priya', role: 'admin' }),
        circleMember({ identity: TOMAS, name: 'Tomás' }),
        circleMember({ identity: JUN, name: 'Jun', online: false }),
      ],
      offers: sharedShown
        ? [{ identity: PRIYA, name: 'Priya', isMine: false, models: [{ id: 'qwen3:14b', tools: true }], available: true, away: false, online: true }]
        : [],
    }),
    circleSnapshot({ key: 'f'.repeat(64), name: 'Neighbours', format: 3 }),
  ],
});

const circleChannels: CircleChannel[] = [
  { id: 'general', name: 'General', unread: 0, mentioned: false },
  { id: 'planting', name: 'Planting', unread: 3, mentioned: true },
  { id: 'tools', name: 'Tool shed', unread: 1, mentioned: false },
];

const reaction = (emoji: string, who: string[]): CircleReaction => ({
  emoji,
  count: who.length,
  mine: who[0] === ME,
  people: who.map((identity, i) => ({ identity, name: memberNames[identity], left: false, at: NOW - (40 - i) * 60_000 })),
});

let messageId = 0;
const circleMessage = (author: string, minutes: number, text: string, extra: Partial<CircleMessage> = {}): CircleMessage => ({
  circleKey: CIRCLE,
  channel: 'general',
  author,
  id: `m${(messageId += 1)}`,
  name: memberNames[author],
  agent: null,
  text,
  at: NOW - minutes * 60_000,
  confirmed: true,
  edited: false,
  deleted: null,
  shared: null,
  call: null,
  mentions: null,
  reply: null,
  reactions: [],
  mine: author === ME,
  ...extra,
});

const generalMessages: CircleMessage[] = [
  circleMessage(PRIYA, 95, 'The seedlings arrived this morning: tomatoes, chard and two trays of beans.', {
    reactions: [reaction('🌱', [ME, TOMAS, JUN]), reaction('🙌', [TOMAS, PRIYA])],
  }),
  circleMessage(TOMAS, 80, 'I can plant on Saturday morning. @Ada, are you bringing the trowels?', {
    mentions: { members: [ME], channel: false },
  }),
  circleMessage(ME, 74, 'Yes, all six. I’ll leave them by the shed on Friday night.', {
    reactions: [reaction('👍', [TOMAS, PRIYA])],
  }),
  circleMessage(PRIYA, 30, '@channel the tap is off until noon on Saturday, so fill the cans on Friday.', {
    mentions: { members: [], channel: true },
    reactions: [reaction('👀', [JUN]), reaction('🙏', [ME, TOMAS])],
  }),
  circleMessage(JUN, 12, 'I’ll bring the long hose for bed D, then.'),
];

const directConversations: DirectConversation[] = [
  { peer: PRIYA, name: 'Priya', online: true, ended: false, last: { at: NOW - 6 * 60_000, text: 'Perfect, see you then.', mine: false, deleted: false }, waiting: 0, unread: 0 },
  { peer: JUN, name: 'Jun', online: false, ended: false, last: { at: NOW - 60 * 60_000, text: 'Thanks!', mine: false, deleted: false }, waiting: 0, unread: 1 },
];

const direct = (author: string, minutes: number, text: string, id: string): DirectMessage => ({
  id,
  author,
  mine: author === ME,
  text,
  at: NOW - minutes * 60_000,
  reply: null,
  edited: false,
  deleted: false,
  delivery: author === ME ? 'delivered' : null,
  neverSent: false,
});

const directMessages: DirectMessage[] = [
  direct(PRIYA, 22, 'Could you keep the shed key this week? I’m away from Sunday.', 'd1'),
  direct(ME, 18, 'Of course. Shall I pick it up after planting?', 'd2'),
  direct(PRIYA, 9, 'That works. It’s on the blue fob, with the padlock key.', 'd3'),
  direct(ME, 7, 'Got it. I’ll put it back on the hook when you’re home.', 'd4'),
  direct(PRIYA, 6, 'Perfect, see you then.', 'd5'),
];

/**
 * Only the Circles destination sees the Circle running, so the published chat screenshots keep
 * a rail without Circle unread counts.
 */
const circlesShown = params.get('view') === 'circles';
const stoppedCircles = {
  status: 'stopped',
  displayName: '',
  snapshot: { identity: '', circles: [] as unknown[] },
  providers: {},
  sharing: { models: [] as unknown[], circles: [] as unknown[], paused: false, away: false },
};

const sharedServicesView: SharedServicesView = {
  sharing: [
    {
      service: 'twenty.main',
      credential: 'member',
      ownerSignIn: null,
      handout: false,
      circle: CIRCLE,
      circleName: 'Garden club',
      offer: { levels: ['read'], away: false, available: true },
      members: [
        { identity: PRIYA, name: 'Priya', level: 'read', callsToday: 4, offline: false },
        { identity: TOMAS, name: 'Tomás', level: 'read', callsToday: 0, offline: false },
        { identity: JUN, name: 'Jun', level: null, callsToday: 0, offline: false },
      ],
    },
  ],
  offered: [],
};

const withState = <T extends object>(value: T) => () => Promise.resolve({ success: true, state: circleState, ...value });

/** The Inference screen has a connected OpenRouter account; the models and prices are invented. */
const inferenceShown = params.get('view') === 'inference';
const cloudModel = (id: string, displayName: string, contextLength: number, prompt: number, completion: number): ListedModel => ({
  id,
  displayName,
  contextLength,
  pricing: { promptPerToken: String(prompt / 1e6), completionPerToken: String(completion / 1e6) },
});
const cloudModels = [
  cloudModel('example/meadow-large', 'Meadow Large', 200_000, 3, 15),
  cloudModel('example/meadow-small', 'Meadow Small', 200_000, 0.8, 4),
  cloudModel('example/orchard-70b', 'Orchard 70B', 131_072, 0.4, 0.6),
  cloudModel('example/willow-coder', 'Willow Coder', 262_144, 0.3, 1.2),
];

/** `?local=refused`: no local model is set up, a scan finds LM Studio, and using its model fails. */
const localRefused = params.get('local') === 'refused';

/**
 * `?pools=1` turns confidential providers on, with one that offers Orchard 70B under another id
 * than OpenRouter's. The provider and its prices are invented.
 */
const poolsShown = params.get('pools') === '1';
const orchardPrice = { inputPerM: 0.5, cachedInputPerM: 0, outputPerM: 0.9 };
const confidentialState: ConfidentialState = {
  enabled: true,
  catalog: { available: true, publishedAt: ago(60 * 24), stale: false, signatureFailed: false },
  models: [{ id: 'orchard-70b', name: 'Orchard 70B', aliases: ['example/orchard-70b'] }],
  providers: [
    {
      id: 'hedgerow',
      name: 'Hedgerow Cloud',
      level: 'B',
      catalogLevel: 'B',
      levelReason: 'Encrypts on this computer to the enclave.',
      keyUrl: 'https://hedgerow.example.com/keys',
      billing: 'Prepaid by card',
      models: ['orchard-70b'],
      offers: [{ modelId: 'orchard-70b', precision: null, price: orchardPrice, turnCost: 0.041 }],
      added: true,
      keyPreview: { configured: true, preview: 'sk-…4f2a' },
      live: null,
      problem: null,
    },
  ],
  withdrawn: [],
  settings: DEFAULT_POOL_SETTINGS,
};

/** `?skill=web`: the open chat's agent wants to save a skill, in a turn that read a web page. */
const skillWrites: StagedSkillWrite[] =
  params.get('skill') === 'web'
    ? [
        {
          pendingId: 'skill-1',
          sessionId: OPEN_CHAT,
          requestId: 'r-skill',
          readWeb: true,
          unreadableOps: 0,
          stagedAt: NOW - 60_000,
          ops: [
            {
              action: 'create',
              name: 'watering-rota',
              content: '# Watering rota\n\nAsk for the volunteers and the beds, then give each person a shift every fourth day.\nSave the rota to `rota.md` in the project folder.\n',
            },
          ],
        },
      ]
    : [];

/** Bridge namespaces whose calls need a real-looking reply; the rest are inert. */
const bridge: Record<string, Record<string, unknown>> = {
  hermesChat: {
    listThreads: ok({ success: true, threads }),
    // No question waits for an answer; the waiting marks read this list on mount.
    listPendingClarifyRequests: ok([]),
    // The zone line's tools: files stay in the stack, web search goes through the search gate.
    listTools: ok({ success: true, tools: ['read_file', 'write_file', 'mcp__searxng__searxng_web_search', 'mcp__searxng__web_url_read'] }),
    getHistory: ({ sessionId }: { sessionId: string }) =>
      Promise.resolve(
        sceneHistory[sessionId]
          ? { success: true, sessionId, messages: sceneHistory[sessionId] }
          : { success: true, sessionId: OPEN_CHAT, messages: history }
      ),
    listMentions: ok({ success: true, mentions: [] }),
    // Nothing left the chat, so the ring in its top bar reads Nothing left.
    getCrossings: ok({ success: true, crossings: { since: ago(60 * 24 * 30), entries: [] } }),
    listProjectMarks: ok([]),
    getSessionInference: ok({
      resolved: { slot: 'local', modelId: 'qwen3:14b', providerDisplayName: 'Local', provenance: 'app-default', configured: true, health: 'reachable', needsRestart: false },
      marks: [],
    }),
    listPendingApprovals: ok([]),
    listStagedSkillWrites: ok(skillWrites),
    listPendingCredentialRequests: ok([]),
    getLoginSaveOptions: ok(null),
    listLoginSaves: ok([]),
    getContextBreakdown: ok({ success: false }),
    startChat: (payload: { requestId: string }) => {
      playTurn(payload.requestId);
      return Promise.resolve({ success: true, requestId: payload.requestId, sessionId: OPEN_CHAT, storedSessionId: OPEN_CHAT });
    },
    ...(runningTurns.length > 0 ? { listRunningTurns: ok(runningTurns) } : {}),
    onCodingProgress: listen('onCodingProgress'),
    onChatPhase: listen('onChatPhase'),
    onChatTool: listen('onChatTool'),
    onChatChunk: listen('onChatChunk'),
    onChatEnd: listen('onChatEnd'),
    onChatApproval: listen('onChatApproval'),
    onChatCredentialRequest: listen('onChatCredentialRequest'),
  },
  ...(historyExported || historyReview ? { chatHistory } : {}),
  agents: {
    list: ok({ success: true, agents, standingDmByAgent: { [BUILTIN_ASSISTANT_SLUG]: builtinDmShown ? BUILTIN_DM : null, researcher: 'dm-researcher', editor: 'dm-editor' }, ...(membersShown ? { projectAgents } : {}) }),
    // The Agent tab's Soul section shows when the excerpt isn't the start of the role.
    getSoul: ok({
      success: true,
      canOpen: true,
      excerpt: 'Warm and plain-spoken. Asks before it acts on anything shared, keeps the garden’s rota and notes tidy, and says so when it isn’t sure.',
    }),
  },
  channels: {
    list: ok({ success: true, channels, lastOpened: { kind: 'hermes', id: openChat } }),
  },
  projects: {
    // No project create was running; the chat screen asks on mount.
    createRunning: ok({ success: true, running: null }),
    list: ok({ success: true, projects, activeId: 'garden', rpcAvailable: true }),
    inspectRemove: ok(removeFacts),
    inspectSources: ok({
      success: true,
      inspect: {
        projectId: 'garden',
        stale: false,
        sources: [
          { id: 'hub', path: '/workspace/garden', hostPath: '/Users/ada/Documents/Community Garden', retrieval: 'files', visibility: 'hub', isHub: true },
        ],
      },
    }),
  },
  circles: {
    getState: ok(circlesShown ? circleState : stoppedCircles),
    // Only Garden club has a chat; the other Circle is quiet.
    chatChannels: ({ key }: { key: string }) =>
      withState({ channels: key === CIRCLE ? circleChannels : [{ id: 'general', name: 'General', unread: 0, mentioned: false }] })(),
    chatMessages: ({ key, channel }: { key: string; channel: string }) =>
      withState({ messages: key === CIRCLE && channel === 'general' ? generalMessages : [], more: false })(),
    dmList: ({ key }: { key: string }) => withState({ conversations: key === CIRCLE ? directConversations : [] })(),
    dmMessages: ({ key, peer }: { key: string; peer: string }) =>
      withState({ messages: key === CIRCLE && peer === PRIYA ? directMessages : [], more: false })(),
    foldersList: withState({ folders: [] }),
    ...(sharedShown ? { services: ok({ success: true, view: sharedServicesView }) } : {}),
    notifyPrefs: ok({ prefs: { level: 'default', channelMentions: true }, resolved: 'all', people: 4, global: { enabled: true, showText: true } }),
    foldersOnMac: ok({ success: true, folders: [] }),
  },
  // Settings → Assistant: this Mac runs the stack, and Check connection finds a running one on
  // another computer. All values are invented.
  stackLocation: {
    getState: ok({ location: null, storedError: null, fixedByEnv: false, version: '0.3.18', job: null, listenerAvailable: false }),
    check: ok({
      kind: 'ready',
      label: 'homeserver.local',
      host: 'homeserver.local',
      version: '0.3.18',
      location: { kind: 'ssh', host: 'homeserver.local', port: 22, user: 'ada', key: { kind: 'agent' }, stackFolder: '~/assistant', hostKeyFingerprint: 'SHA256:xYz0pQ1rStUvWxYzAbCdEfGhIjKlMnOpQrStUvWxYz0' },
    }),
  },
  kanban: {
    snapshot: ok({ available: true, tasks: [], checkedAt: Math.round(NOW / 1000) }),
  },
  // Off unless asked for, so the in-app agent button shows as before.
  desktopAgent: {
    get: ok({ available: desktopShown, on: desktopShown, hidden: false, shortcut: null }),
  },
  ...(hostAccess
    ? {
        hostBridge: {
          getHostAccess: ok({
            available: true,
            level: 'standard',
            effective: 'standard',
            fullDiskAccess: 'unchecked',
            unavailableReason: null,
            hidden: [],
          }),
          ...(reachShown
            ? {
                agentStopped: ok({ stopped: false }),
                listGrants: ok([{}]),
                getBrowserState: ok({ chromeInstalled: true, settings: { enabled: true } }),
              }
            : {}),
        },
      }
    : {}),
  ...(reachShown
    ? {
        hermesVault: {
          listLogins: ({ agentSlug }: { agentSlug: string }) =>
            Promise.resolve({ success: true, logins: agentSlug === BUILTIN_ASSISTANT_SLUG ? [{}] : [] }),
        },
        calendars: { list: ok({ success: true, accounts: [] }) },
      }
    : {}),
  ...(planShown
    ? { stepPlans: { isOn: ok(true), open: ok({ success: true, view: openDayView }) } }
    : {}),
  codingFolders: {
    list: ok({ success: true, managed: true, grants: [] }),
    busy: ok({ busy: false, sessions: [] }),
  },
  assistantStack: {
    getStatus: ok(stackStatus),
    getLifecycle: ok({ phase: 'ready', services: [], startedAt: NOW, message: null }),
    ensureRunning: ok({ success: true, status: stackStatus }),
    getWebSearchMode: ok({ mode: 'gate', available: true }),
  },
  addons: {
    list: ok(addons),
    snapshot: ok(null),
    runningWork: ok([]),
    pending: ok([]),
    twentyWorkspaces: ok({ success: true, workspaces: [] }),
    actualOverview: ok(null),
    bitwardenOverview: ok(null),
    bitwarden: withInert({
      overview: ok(addonOn === 'bitwarden' ? bitwardenOverview : null),
      refresh: ok(addonOn === 'bitwarden' ? bitwardenOverview : null),
    }),
    vikunja: withInert({
      account: ok({ username: 'ada' }),
      copyPassword: ok({ success: true }),
      open: ok({ success: true }),
      instances: ok(vikunjaStores),
    }),
    emailOverview: ok(null),
  },
  // Release notes (ADR 0059): a launch that upgraded, with nothing read yet.
  whatsNew: {
    getState: ok({
      currentVersion: '0.0.1-rc.12',
      upgradedFrom: '0.0.1-rc.11',
      firstInstall: false,
      seen: [],
      popups: true,
    }),
    markSeen: ok(undefined),
    setPopups: ok(undefined),
  },
  // The composer asks for the chat's writing voice as it mounts; an unanswered call resolves to
  // null, which the caller reads as a result object (ADR 0056 §6).
  writingVoices: {
    list: ok({ success: true, voices: writingVoices }),
    getChat: (sessionId: string) =>
      Promise.resolve(
        sessionId === GRANT_CHAT
          ? { success: true, voice: { voiceId: 'letter', voiceName: 'Letter to the council', marks: [] } }
          : { success: false, error: 'none kept' }
      ),
    samples: ok({ success: true, samples: [] }),
    users: ok({ success: true, users: [] }),
  },
  // The Check pane asks whether a detector add-on answers; none does here.
  writingCheck: {
    detectorStatus: ok({ available: false }),
  },
  ...(poolsShown
    ? {
        confidential: {
          getState: ok(confidentialState),
          rank: ok({
            floor: 'B',
            serving: [
              {
                providerId: 'hedgerow',
                offer: { providerModelId: 'orchard-70b', precision: null, contextLength: 131_072, inputTypes: ['text'], price: orchardPrice },
                price: orchardPrice,
                cost: 0.041,
              },
            ],
            excluded: [],
          }),
        },
      }
    : {}),
  // The Inference screen asks whether agent sign-up is switched on.
  featureFlags: { get: ok({ flags: [] }) },
  // No agent sign-ups have run.
  providerSignup: { runs: ok([]) },
  onboarding: {
    probeSlotHealth: ok({ health: 'reachable' }),
    getStatus: ok({
      configured: true,
      encryptionAvailable: true,
      appDefault: 'local',
      slots: {
        ...(localRefused ? {} : { local: { configured: true, modelId: 'qwen3:14b', health: 'reachable', endpointUrl: 'http://127.0.0.1:11434/v1' } }),
        ...(inferenceShown ? { openrouter: { configured: true, modelId: cloudModels[0].id, health: 'reachable', endpointUrl: 'https://openrouter.ai/api/v1' } } : {}),
      },
    }),
    ...(localRefused
      ? {
          discoverLocalLlms: ok({
            success: true,
            endpoints: [
              { runtime: 'lmstudio', displayName: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', models: [{ id: 'qwen3-14b', loaded: true }, { id: 'gemma-3-12b', loaded: false }] },
            ],
          }),
          adoptLocalLlm: ok({ success: false, error: 'LM Studio is no longer reachable.' }),
        }
      : {}),
    ...(inferenceShown
      ? {
          getAppSwitch: ok({ appSwitch: null }),
          listConfiguredEndpointModels: ok({ success: true, models: cloudModels }),
        }
      : {}),
  },
};
/**
 * Fake answers that code kept outside the public repository adds, from a `screenshot.ts` one
 * folder below a top-level folder of `src`: the calls its screens make on mount, on every scene,
 * and its own release notes scenes. Its default export gets the page's parameters and returns
 * bridge namespaces, merged over the ones above call by call. The public tree has no such file.
 */
type ExperimentShot = (params: URLSearchParams) => Record<string, Record<string, unknown>>;
const experimentShots = import.meta.glob<{ default: ExperimentShot }>('../../src/*/*/screenshot.ts', { eager: true });
for (const { default: shot } of Object.values(experimentShots)) {
  for (const [name, calls] of Object.entries(shot(params))) bridge[name] = { ...bridge[name], ...calls };
}

(window as unknown as { electronAPI: unknown }).electronAPI = new Proxy(
  {},
  {
    get: (_target, key) => {
      const known = typeof key === 'string' ? bridge[key] : undefined;
      if (!known) return inert();
      // A stubbed namespace answers its own calls; anything else it is asked falls back to inert.
      return new Proxy(known, {
        get: (target, name) => {
          if (typeof name === 'string' && name in target) return target[name];
          return isSubscription(name) ? subscribe : inert();
        },
      });
    },
  }
);

/** `?view=` opens a destination, for the release notes scenes (ADR 0059). */
const Harness: React.FC = () => {
  const [view, setView] = React.useState<ProductDestination>(
    (params.get('view') as ProductDestination | null) ?? 'chat'
  );
  return <ProductReadyShell view={view} onNavigate={setView} />;
};

createRoot(document.getElementById('root')!).render(<Harness />);
