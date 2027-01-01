import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  BookOpen,
  CircleHelp,
  Code,
  Database,
  KeyRound,
  MessageCircle,
  Network,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Workflow,
  X,
  type LucideIcon,
} from 'lucide-react';
import type {
  AssistantStackLifecycleStage,
  AssistantStackServiceProgress,
} from '../../../shared/types/assistantStack';
import { FormError } from '@boundaryapp/ui/alert';
import { Button } from '@boundaryapp/ui/button';
import { useCopyText } from '@boundaryapp/ui/ownerDocument';
import { useDismiss, useEscapeToClose } from '@boundaryapp/ui/use-dismiss';
import { Stepper, type StepperStep } from '@boundaryapp/ui/stepper';
import { useRovingRadio } from '@boundaryapp/ui/use-roving-radio';
import { useWhatsNew } from '../whatsNew/state';
import { WhatsNewCard } from './WhatsNewCard';
import { ServiceProgressCards } from '../ServiceProgressCards';
import { describeStartupError } from '../../../shared/startupErrors';
import type { StartupDownload } from '../../../shared/startupDownload';
import type { StartTiming } from '../../../shared/startupTiming';
import { formatBytes, joinNames } from '../../../shared/utils/format';
import {
  SLOW_STAGE_MS,
  slowStageHint,
  stageCopy,
  startupEstimate,
  startupProgress,
  startupTools,
  toolFill,
  toolState,
  type StartupTool,
  type StartupToolId,
  type StartupToolState,
  type StartupVariant,
} from './startupModel';
import { rendererExperiments } from '../../experiments';
import './startup.css';
import { APP_NAME } from '../../../shared/buildIdentity';
import { THIS_HOST } from '../thisHost';

const TOOL_ICONS: Record<StartupToolId, LucideIcon> = {
  assistant: MessageCircle,
  model: KeyRound,
  search: Search,
  memory: Network,
  research: BookOpen,
  automations: Workflow,
  database: Database,
  coding: Code,
};

/** A later launch that runs this long gets the tool story too. */
export const STORY_DELAY_MS = 6_000;
/** Story cards stay up long enough to read (Discord's tips are a known complaint). */
export const STORY_CARD_MS = 9_000;

export interface StartupScreenProps {
  /** `first-run` is the last setup step; `launch` is every later start. */
  variant: StartupVariant;
  stage?: AssistantStackLifecycleStage;
  /** Epoch ms the current stage began (lifecycle snapshot). */
  stageStartedAt?: number;
  /** Raw lifecycle message; shown only under Show details. */
  message?: string | null;
  services: AssistantStackServiceProgress[];
  /** Image bytes pulled so far (lifecycle snapshot). */
  download?: StartupDownload;
  /** This start's milestones and what earlier starts took (lifecycle snapshot). */
  startTiming?: StartTiming;
  error?: string | null;
  onRetry?: () => void;
  retrying?: boolean;
  /** More buttons beside **Try again** on an error, such as **Stack location…**. */
  errorActions?: React.ReactNode;
  /** Ends an engine update's download, offered once it has run a minute. */
  onSkipEngineUpgrade?: () => void;
  /** Setup's stepper, shown on first run so the last step reads as part of setup. */
  setupSteps?: { steps: StepperStep[]; currentId: string };
}

/** Matches the startup.css breakpoint where the details panel docks beside the column. */
const PANEL_BESIDE_QUERY = '(min-width: 1000px)';

function panelFitsBeside(): boolean {
  return typeof window.matchMedia !== 'function' || window.matchMedia(PANEL_BESIDE_QUERY).matches;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Full-window start-up screen (ADR 0029). No app chrome: the user can't do
 * anything until the assistant is up, so the screen shows the tools arriving
 * and what each one is for.
 */
export const StartupScreen: React.FC<StartupScreenProps> = ({
  variant,
  stage,
  stageStartedAt,
  message,
  services,
  download,
  startTiming,
  error,
  onRetry,
  retrying = false,
  errorActions,
  onSkipEngineUpgrade,
  setupSteps,
}) => {
  const isError = Boolean(error) || stage === 'error';
  const isReady = !isError && stage === 'ready';
  const [now, setNow] = useState(() => Date.now());
  const mountedAt = useRef(now);
  const stageSeenAt = useRef<{ stage?: AssistantStackLifecycleStage; at: number }>({
    stage,
    at: now,
  });
  if (stageSeenAt.current.stage !== stage) stageSeenAt.current = { stage, at: now };

  useEffect(() => {
    if (isReady || isError) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [isReady, isError]);

  const msInStage = now - (stageStartedAt ?? stageSeenAt.current.at);
  const highWater = useRef(0);
  const toolHighWater = useRef<Partial<Record<StartupToolId, number>>>({});
  // Leaving the error state is a new start; main resets its progress there too (a wave
  // boundary), so the bar and the download rate start again instead of at the failed peak.
  const attempt = useRef({ failed: isError, count: 0 });
  if (attempt.current.failed !== isError) {
    if (attempt.current.failed) {
      attempt.current.count += 1;
      highWater.current = 0;
      toolHighWater.current = {};
    }
    attempt.current.failed = isError;
  }
  highWater.current = Math.max(highWater.current, startupProgress(stage, startTiming, now));
  const pct = Math.round(highWater.current * 100);

  const showStory =
    !isError && !isReady && (variant === 'first-run' || now - mountedAt.current >= STORY_DELAY_MS);
  const tools = startupTools(services);
  // An upgrade's notes take the story slot: a wait is a good moment to read what changed.
  const whatsNew = useWhatsNew();
  const notes =
    whatsNew?.current && whatsNew.unseen && whatsNew.current.slides.length > 0
      ? whatsNew.current
      : null;
  const cards = notes ? notes.slides.length : tools.length;
  const [pickedCard, setCard] = useState(0);
  const card = pickedCard % cards;
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (!showStory || paused || prefersReducedMotion()) return;
    const timer = setInterval(() => setCard((index) => (index + 1) % cards), STORY_CARD_MS);
    return () => clearInterval(timer);
  }, [showStory, paused, card, cards]);

  const [detailsOpen, setDetailsOpen] = useState(false);
  // An error opens the panel once, where it fits beside the column; it can be closed.
  useEffect(() => {
    if (isError && panelFitsBeside()) setDetailsOpen(true);
  }, [isError]);

  const states = tools.map((tool) => toolState(tool, services));
  if (startTiming) {
    for (const tool of tools) {
      toolHighWater.current[tool.id] = Math.max(
        toolHighWater.current[tool.id] ?? 0,
        toolFill(tool, services, startTiming, now)
      );
    }
  }
  const fills = tools.map((tool) => toolHighWater.current[tool.id] ?? 0);
  // The ring highlights a tool; release notes leave it alone.
  const highlighted = showStory && !notes ? card : -1;
  const lookAt = highlighted >= 0 ? highlighted : states.findIndex((s) => s === 'working');

  const failure = isError ? describeStartupError(error ?? message, THIS_HOST) : null;
  const headline = failure
    ? failure.title
    : isReady
      ? 'Your assistant is ready'
      : stage === 'engineUpgrade'
        ? 'Updating the container engine'
        : variant === 'first-run'
        ? 'Setting up your assistant'
        : 'Starting your assistant';
  const stageLine = failure ? failure.body : stageCopy(stage, variant);
  const downloading = useDownloadLine(download, now, !isError && !isReady, attempt.current.count);
  const heldEstimate = useRef<{ key: string; minutes?: number }>({ key: '' });
  const estimateKey = `${attempt.current.count}:${startTiming?.kind}`;
  if (heldEstimate.current.key !== estimateKey) heldEstimate.current = { key: estimateKey };
  const estimate =
    // An engine update is outside what earlier starts took.
    startTiming && !isError && !isReady && stage !== 'engineUpgrade'
      ? startupEstimate(startTiming, now, heldEstimate.current.minutes)
      : null;
  if (estimate?.minutes !== undefined) heldEstimate.current.minutes = estimate.minutes;
  const slow =
    !isError &&
    !isReady &&
    !downloading &&
    msInStage >= SLOW_STAGE_MS &&
    (!estimate || Boolean(estimate.unknown));

  return (
    <div
      className="su-root"
      data-state={isError ? 'error' : isReady ? 'ready' : 'working'}
      aria-busy={!isError && !isReady}
    >
      {setupSteps && (
        <div className="su-top">
          <Stepper steps={setupSteps.steps} currentId={setupSteps.currentId} />
        </div>
      )}
      <div className="su-column">
        <ToolRing
          tools={tools}
          states={states}
          fills={startTiming && !isError ? fills : undefined}
          highlighted={highlighted}
          lookAt={lookAt}
          mood={isError ? 'error' : isReady ? 'ready' : 'working'}
          onPick={showStory && !notes ? setCard : undefined}
        />

        {/* Fixed height, so a hint, story card or error never moves the ring or footer. Release
            notes take a taller card, so the slot is sized for them while there are any. */}
        <div className="su-stage" data-story={notes ? 'notes' : undefined}>
          <div className="su-heading">
            <h1>{headline}</h1>
            <p role="status" aria-live="polite">
              {stageLine}
            </p>
            {downloading && <p className="su-hint">{downloading}</p>}
            {slow && <p className="su-hint">{slowStageHint(stage)}</p>}
            {estimate && !downloading && !slow && <p className="su-hint">{estimate.text}</p>}
            {slow && stage === 'engineUpgrade' && onSkipEngineUpgrade && (
              <SkipEngineUpgrade onSkip={onSkipEngineUpgrade} />
            )}
          </div>

          {!isError && (
            <div
              className="su-bar"
              role="progressbar"
              aria-label="Start-up progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              aria-valuetext={stageLine}
            >
              <span style={{ width: `${pct}%` }} />
            </div>
          )}

          {!isError && (
            <div className="su-story-slot">
              {showStory &&
                (notes ? (
                  <WhatsNewCard release={notes} index={card} onPick={setCard} onPause={setPaused} />
                ) : (
                  <StoryCard tools={tools} index={card} onPick={setCard} onPause={setPaused} />
                ))}
            </div>
          )}

          {isError && (onRetry || errorActions) && (
            <div className="su-retry-row flex flex-wrap justify-center gap-2">
              {onRetry && (
                <Button type="button" className="su-retry" onClick={onRetry} disabled={retrying}>
                  {retrying ? 'Retrying…' : 'Try again'}
                </Button>
              )}
              {errorActions}
            </div>
          )}
        </div>

        <div className="su-footer">
          {!isError && !isReady && <WhyPopover firstRun={variant === 'first-run'} tools={tools} />}
          {!isReady && (
            <StartupDetails open={detailsOpen} onToggle={() => setDetailsOpen((open) => !open)}>
              {error ? <RawError text={error} /> : message && <p className="su-log">{message}</p>}
              <ServiceProgressCards services={services} tone="start" />
            </StartupDetails>
          )}
        </div>
      </div>
    </div>
  );
};

/** Goes on without the engine update. It is offered again at the next launch. */
const SkipEngineUpgrade: React.FC<{ onSkip: () => void }> = ({ onSkip }) => {
  const [skipped, setSkipped] = useState(false);
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      disabled={skipped}
      onClick={() => {
        setSkipped(true);
        onSkip();
      }}
    >
      {skipped ? 'Restarting the engine…' : 'Start without updating'}
    </Button>
  );
};

/** Bytes are considered stalled after this long without growth; the line hides. */
const DOWNLOAD_IDLE_MS = 10_000;
/** Speed is averaged over this window. */
const RATE_WINDOW_MS = 5_000;

/** “1.2 GB downloaded · 9 MB/s” while image bytes are arriving, otherwise null. */
function useDownloadLine(
  download: StartupDownload | undefined,
  now: number,
  active: boolean,
  /** A new start: earlier samples would compare against the last attempt's bytes. */
  attempt: number
): string | null {
  const samples = useRef<{ attempt: number; list: { at: number; bytes: number }[] }>({
    attempt,
    list: [],
  });
  if (samples.current.attempt !== attempt) samples.current = { attempt, list: [] };
  const bytes = download?.receivedBytes ?? 0;
  const list = samples.current.list;
  if (bytes > 0 && (list.length === 0 || list[list.length - 1].bytes !== bytes)) {
    list.push({ at: Date.now(), bytes });
  }
  while (list.length > 2 && list[1].at < now - RATE_WINDOW_MS) list.shift();
  if (!active || bytes === 0) return null;
  const last = list[list.length - 1];
  if (now - last.at > DOWNLOAD_IDLE_MS) return null;
  const first = list[0];
  const seconds = (last.at - first.at) / 1000;
  const rate = seconds >= 1 ? (last.bytes - first.bytes) / seconds : 0;
  return rate > 0
    ? `${formatBytes(bytes)} downloaded · ${formatBytes(rate)}/s`
    : `${formatBytes(bytes)} downloaded`;
}

/** The error exactly as the stack reported it, for troubleshooting or a bug report. */
const RawError: React.FC<{ text: string }> = ({ text }) => {
  const [copied, setCopied] = useState<boolean | null>(null);
  const copyText = useCopyText();
  const copy = useCallback(() => {
    void copyText(text).then(setCopied);
  }, [copyText, text]);
  return (
    <div className="su-raw">
      <pre>{text}</pre>
      <Button type="button" variant="secondary" size="sm" onClick={copy}>
        {copied ? 'Copied' : 'Copy details'}
      </Button>
      <FormError className="mb-0">{copied === false ? 'Couldn’t copy the details.' : null}</FormError>
    </div>
  );
};

/**
 * Technical progress, one click away. Opens as a panel on the right edge so the
 * screen never grows taller than the window.
 */
export const StartupDetails: React.FC<{
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}> = ({ open, onToggle, children }) => {
  const panelId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(open);

  // Focus follows the user's click: into the panel on open, back to the toggle on close.
  useEffect(() => {
    if (open && !wasOpen.current) closeRef.current?.focus();
    if (!open && wasOpen.current && document.activeElement === document.body) {
      toggleRef.current?.focus();
    }
    wasOpen.current = open;
  }, [open]);

  useEscapeToClose(onToggle, !open);

  return (
    <div className="su-details">
      <button
        ref={toggleRef}
        type="button"
        className="su-pill"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
      >
        {open ? <PanelRightClose aria-hidden="true" /> : <PanelRightOpen aria-hidden="true" />}
        {open ? 'Hide details' : 'Show details'}
      </button>
      {open && (
        <aside id={panelId} className="su-panel" aria-label="Details">
          <header className="su-panel-head">
            <h2>Details</h2>
            <Button
              ref={closeRef}
              type="button"
              variant="quiet"
              size="icon-sm"
              aria-label="Close details"
              onClick={onToggle}
            >
              <X aria-hidden="true" />
            </Button>
          </header>
          <div className="su-details-body">{children}</div>
        </aside>
      )}
    </div>
  );
};

/** How each tool reads in the popover's sentence; the assistant and model link aren't listed. */
const WHY_PHRASES: Partial<Record<StartupToolId, string>> = {
  search: 'web search',
  research: 'deep research',
  memory: 'long-term memory',
  automations: 'automations',
  database: 'a shared database',
  coding: 'a coding agent',
};

/** ": web search, deep research and a coding agent" for the tools that are starting. */
function whyList(tools: StartupTool[]): string {
  const phrases: string[] = [];
  for (const tool of tools) {
    const phrase = WHY_PHRASES[tool.id];
    if (phrase) phrases.push(phrase);
  }
  return phrases.length === 0 ? '' : `: ${joinNames(phrases)}`;
}

/** Why start-up is slow, as a popover that opens up over the story card. */
const WhyPopover: React.FC<{ firstRun: boolean; tools: StartupTool[] }> = ({
  firstRun,
  tools,
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  useDismiss(rootRef, open, () => setOpen(false), { returnFocusTo: buttonRef });

  return (
    <div className="su-why" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="su-pill"
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => setOpen((value) => !value)}
      >
        <CircleHelp aria-hidden="true" />
        Why does this take a while?
      </button>
      {open && (
        <div id={popoverId} className="su-why-popover" role="note">
          {firstRun ? (
            <p>
              {APP_NAME} is installing open-source AI tools that usually take a software developer to
              set up{whyList(tools)}. It downloads them once, connects them to each other and runs each one in its own
              container on {THIS_HOST}. You don’t need to do anything. Later launches skip the
              download.
            </p>
          ) : (
            <p>
              Each tool runs in its own container on {THIS_HOST}. {APP_NAME} starts them and checks that
              they can reach each other and your model before you start chatting.
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export type Mood = 'working' | 'ready' | 'error' | 'sleeping';

const START_WORDS: Record<StartupToolState, string> = {
  done: 'ready',
  working: 'starting',
  pending: 'waiting',
  error: 'failed',
};

export const ToolRing: React.FC<{
  /** The tiles, in ring order; `states` and `fills` follow it. */
  tools: StartupTool[];
  states: StartupToolState[];
  /** Each tile's outline fill, 0 to 1. Without it a working tile shows a travelling arc. */
  fills?: number[];
  highlighted: number;
  lookAt: number;
  mood: Mood;
  onPick?: (index: number) => void;
  /** Screen-reader word for each tile state. */
  words?: Record<StartupToolState, string>;
}> = ({ tools, states, fills, highlighted, lookAt, mood, onPick, words = START_WORDS }) => {
  const step = 360 / tools.length;
  // A pickable ring is a radio group: one Tab stop, and arrows move round the wheel and pick.
  const { itemProps } = useRovingRadio({
    values: tools.map((tool) => tool.id),
    value: tools[highlighted]?.id ?? null,
    onChange: (id) => onPick?.(tools.findIndex((tool) => tool.id === id)),
  });
  return (
    <div className="su-ring">
      <svg className="su-boundary" viewBox="0 0 300 300" aria-hidden="true">
        <circle cx="150" cy="150" r="140" />
      </svg>
      <Figure mood={mood} angle={lookAt >= 0 ? lookAt * step : null} />
      <ul className="su-tiles" aria-label="Your tools" role={onPick ? 'radiogroup' : undefined}>
        {tools.map((tool, index) => {
          const Icon = TOOL_ICONS[tool.id];
          const state = states[index];
          const label = `${tool.label}: ${words[state]}`;
          const fill = fills?.[index];
          const box = (
            <span className="su-tile-box">
              <Icon aria-hidden="true" />
              {fill !== undefined && (state === 'pending' || state === 'working') && (
                <TileFill fill={fill} />
              )}
            </span>
          );
          return (
            <li
              key={tool.id}
              role={onPick ? 'none' : undefined}
              className="su-tile"
              data-state={state}
              data-filled={fill !== undefined || undefined}
              data-highlighted={index === highlighted || undefined}
              style={{ '--a': `${index * step}deg` } as React.CSSProperties}
            >
              {onPick ? (
                <button
                  type="button"
                  role="radio"
                  aria-label={label}
                  aria-checked={index === highlighted}
                  {...itemProps(tool.id)}
                  onClick={() => onPick(index)}
                >
                  {box}
                </button>
              ) : (
                <span role="img" aria-label={label}>
                  {box}
                </span>
              )}
              <span className="su-tile-label" aria-hidden="true">
                {tool.label}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
};

/** The tile's outline as a progress bar, running clockwise from the top. */
const TileFill: React.FC<{ fill: number }> = ({ fill }) => (
  <svg className="su-tile-fill" viewBox="0 0 44 44" aria-hidden="true">
    <path
      d="M22 .75H31.25A12 12 0 0 1 43.25 12.75V31.25A12 12 0 0 1 31.25 43.25H12.75A12 12 0 0 1 .75 31.25V12.75A12 12 0 0 1 12.75 .75H22"
      pathLength={100}
      style={{ strokeDasharray: `${fill * 100} 100` }}
    />
  </svg>
);

/** An experiment's figure when one draws the ring's centre, otherwise the face. */
const Figure: React.FC<{ mood: Mood; angle: number | null }> = (props) => {
  const RingFigure = rendererExperiments.find((e) => e.RingFigure)?.RingFigure ?? Face;
  return <RingFigure {...props} />;
};

/** The assistant: glances at whatever is being worked on, smiles when ready. */
const Face: React.FC<{ mood: Mood; angle: number | null }> = ({ mood, angle }) => {
  const rad = angle === null ? 0 : ((angle - 90) * Math.PI) / 180;
  const look = angle === null ? { x: 0, y: 0 } : { x: Math.cos(rad) * 3.5, y: Math.sin(rad) * 2.5 };
  return (
    <svg className="su-face" data-mood={mood} viewBox="0 0 80 80" aria-hidden="true">
      <line className="su-face-stalk" x1="40" y1="14" x2="40" y2="6" />
      <circle className="su-face-bulb" cx="40" cy="6" r="3.5" />
      <rect className="su-face-body" x="10" y="14" width="60" height="54" rx="18" />
      <g className="su-face-eyes" style={{ transform: `translate(${look.x}px, ${look.y}px)` }}>
        {mood === 'ready' ? (
          <>
            <path d="M24 42 q5 -7 10 0" />
            <path d="M46 42 q5 -7 10 0" />
          </>
        ) : mood === 'error' ? (
          <>
            <path d="M25 41 h8" />
            <path d="M47 41 h8" />
          </>
        ) : mood === 'sleeping' ? (
          <>
            <path d="M24 40 q5 5 10 0" />
            <path d="M46 40 q5 5 10 0" />
          </>
        ) : (
          <g className="su-face-blink">
            <rect x="25" y="34" width="8" height="13" rx="4" />
            <rect x="47" y="34" width="8" height="13" rx="4" />
          </g>
        )}
      </g>
    </svg>
  );
};

const StoryCard: React.FC<{
  tools: StartupTool[];
  index: number;
  onPick: (index: number) => void;
  onPause: (paused: boolean) => void;
}> = ({ tools, index, onPick, onPause }) => {
  const tool = tools[index];
  const Icon = TOOL_ICONS[tool.id];
  return (
    <section
      className="su-story"
      aria-roledescription="carousel"
      aria-label="What you’re getting"
      onMouseEnter={() => onPause(true)}
      onMouseLeave={() => onPause(false)}
      onFocus={() => onPause(true)}
      onBlur={() => onPause(false)}
    >
      <div className="su-card" key={tool.id} aria-roledescription="slide">
        <span className="su-card-icon">
          <Icon aria-hidden="true" />
        </span>
        <div>
          <h2>{tool.title}</h2>
          <p>{tool.benefit}</p>
        </div>
      </div>
      <div className="su-dots">
        {tools.map((item, i) => (
          <button
            key={item.id}
            type="button"
            aria-label={`Show ${item.title}`}
            aria-current={i === index || undefined}
            onClick={() => onPick(i)}
          />
        ))}
      </div>
    </section>
  );
};
