import { z } from 'zod';
import type { TimeoutFloor } from './actionFloors';
import { parseDuration } from './duration';
import { hasStrayReference, isVariableName, referencedVars } from './variables';

export const MAX_PROBE_LINES = 50;
export const MAX_PATTERN_CHARS = 200;

/** Names the host allows in a package. Core checks packages against it and doesn't know the names itself. */
export interface PackageVocabulary {
  format: string;
  actions: readonly string[];
  stateQueries: readonly string[];
  events: readonly string[];
  logFiles: readonly string[];
  logsAction: string;
  /**
   * An action that takes the tester’s machine off the network for a while and replies `{ back }`, the
   * milliseconds until it is reachable again. A passing result opens a window in which the host
   * doesn't count that tester's silence as leaving the run.
   */
  offlineAction?: string;
  /**
   * An action that ends the app's process and brings it back. A step with it ends a run's first
   * process, so the runner saves a checkpoint first. Only packages whose roles are all developer
   * may use it, and the step can't be `always` or ask for approval.
   */
  relaunchAction?: string;
  /** Argument keys each action needs. Only presence is checked, not the value. */
  requiredArgs: Readonly<Record<string, readonly string[]>>;
  /** Feature flags a package may name in `requiresFlag`; none when absent. */
  flags?: readonly string[];
  /** Scopes a developer role may name in `keeps`, such as `store:drafts`; none when absent. */
  keepScopes?: readonly string[];
  /**
   * The host's own cross-step rules, run after the format's: each problem is one error line.
   * `prefixes[i]` is how errors name step `i`, as the format's own errors do.
   */
  packageRules?(steps: readonly TestStep[], prefixes: readonly string[]): string[];
  /** The least time each slow action needs; a step's `timeout` below it is refused. None when absent. */
  timeoutFloor?: TimeoutFloor;
}

/** Whether any step runs the vocabulary's relaunch action. */
export function usesRelaunch(pkg: Pick<TestPackage, 'steps'>, vocabulary: Pick<PackageVocabulary, 'relaunchAction'>): boolean {
  const action = vocabulary.relaunchAction;
  return action !== undefined && pkg.steps.some((s) => 'action' in s && s.action === action);
}

export type Approval = 'none' | 'tester' | 'host' | 'both';

export interface LogProbe {
  id: string;
  file: string;
  pattern: string;
  maxLines: number;
}

interface StepBase {
  id: string;
  role: string;
  approval?: Approval;
  why?: string;
  always?: boolean;
  continueOnFail?: boolean;
  /**
   * When this step fails, skips the rest of its part (up to the next ready step) instead of halting
   * the run. The skipped steps count against the run. Action and expect steps only.
   */
  skipPart?: boolean;
  timeout?: string;
  /** Stops the run when this human step's answer isn't the passing one. Human steps only. */
  halt?: boolean;
  save?: Record<string, string>;
}

export interface ActionStep extends StepBase {
  action: string;
  args?: Record<string, unknown>;
  /** The step passes when the action fails with this code, and fails if it succeeds. */
  refused?: string;
}

export type ExpectSpec =
  | { event: string; match: Record<string, unknown>; within: string }
  | {
      state: string;
      args: Record<string, unknown>;
      match: Record<string, unknown>;
      within: string;
      /** The state must keep matching this long, without a break, before the step passes. Shorter than `within`. */
      hold?: string;
    };

export interface ExpectStep extends StepBase {
  expect: ExpectSpec;
}

/** The answer the host adds to a question that follows a ready step, so a tester can say the thing never appeared. */
export const NOT_SEEN = 'I didn’t see it';
/** The answer the host adds to every question, for a tester who can't tell. It records the step not-observed. */
export const NOT_SURE = 'Not sure';

/** A button label, or a label with a sentence saying what choosing it tells us. */
export type HumanAnswer = string | { label: string; means: string };

function answerLabel(a: HumanAnswer): string {
  return typeof a === 'string' ? a : a.label;
}

export interface HumanStep extends StepBase {
  /**
   * `after` names an earlier ready step for the same role; the question waits until that step is done.
   * A question with no `pass` asks for information: any of its answers passes.
   */
  human: {
    ask: string;
    answers: HumanAnswer[];
    pass?: string;
    after?: string;
    /** What to do just before this question, shown in the part's checklist. Only with `after`. */
    do?: string[];
  };
}

/** The answers a question card offers: the package's labels, then the ones the host adds. */
export function offeredAnswers(human: HumanStep['human']): string[] {
  return [...human.answers.map(answerLabel), ...(human.after !== undefined ? [NOT_SEEN] : []), NOT_SURE];
}

/**
 * A question step's status for an answer. Not sure, and I didn't see it on a question that offers
 * it, are not-observed. An answer the card didn't offer fails.
 */
export function answerStatus(human: HumanStep['human'], answer: string): 'passed' | 'failed' | 'not-observed' {
  if (!offeredAnswers(human).includes(answer)) return 'failed';
  if (answer === NOT_SURE || answer === NOT_SEEN) return 'not-observed';
  return human.pass === undefined || answer === human.pass ? 'passed' : 'failed';
}

/** Tells a tester where to go and what to watch, then lets the run carry on while they do it. */
export interface ReadyStep extends StepBase {
  /** `title` names the part this step starts; `do` is the checklist the person ticks while it runs. */
  ready: { where: string; watch: string; title?: string; do?: string[] };
}

export interface AgentStep extends StepBase {
  agent: { instruction: string; tools: string[] };
}

export type TestStep = ActionStep | ExpectStep | HumanStep | AgentStep | ReadyStep;

export interface TestPackage {
  format: string;
  id: string;
  title: string;
  minAppVersion?: string;
  /** The app release this package first shipped in. */
  added?: string;
  /** The app release its latest change ships in. */
  updated?: string;
  /** A feature flag that must be on for the package to be listed or started. */
  requiresFlag?: string;
  /**
   * `destroys` names what the run deletes on the machine that plays the role. `keeps` names scopes the
   * host backs up before the first step and puts back when the run ends; developer roles only.
   */
  roles: Record<string, { who: 'developer' | 'tester'; count?: number; destroys?: string[]; keeps?: string[] }>;
  logs: LogProbe[];
  steps: TestStep[];
}

/** Whether any role names something the run deletes. */
export function isDestructive(pkg: Pick<TestPackage, 'roles'>): boolean {
  return Object.values(pkg.roles).some((r) => r.destroys !== undefined);
}

/** Every scope a developer role keeps, in the package's order, each once; empty when none keeps any. */
export function keptScopes(pkg: Pick<TestPackage, 'roles'>): string[] {
  const scopes = Object.values(pkg.roles).flatMap((r) => (r.who === 'developer' ? (r.keeps ?? []) : []));
  return [...new Set(scopes)];
}

/** What's wrong with one role's `keeps`, as `roles.<role>.keeps: problem` lines. */
function keepsProblems(name: string, role: TestPackage['roles'][string], known: readonly string[]): string[] {
  if (role.keeps === undefined) return [];
  const where = `roles.${name}.keeps`;
  const problems: string[] = [];
  if (role.who !== 'developer') problems.push(`${where}: only a developer role can keep data`);
  if (role.destroys === undefined) problems.push(`${where}: a role that keeps data also names what the run deletes in destroys`);
  const seen = new Set<string>();
  for (const scope of role.keeps) {
    if (seen.has(scope)) problems.push(`${where}: "${scope}" is named twice`);
    else if (!known.includes(scope)) problems.push(`${where}: unknown scope "${scope}"`);
    seen.add(scope);
  }
  return problems;
}

export type ParseResult = { ok: true; pkg: TestPackage } | { ok: false; errors: string[] };

const KINDS = ['action', 'expect', 'human', 'agent', 'ready'] as const;
export { parseDuration };

const record = z.record(z.string(), z.unknown());
/** Most checklist items a ready step or question may carry. */
const MAX_DO_ITEMS = 12;
/** Most characters in one checklist item; the tester's card schema refuses longer ones. */
export const MAX_PART_TEXT = 500;
const doList = z.array(z.string().min(1).max(MAX_PART_TEXT)).min(1).max(MAX_DO_ITEMS).optional();
const commonStep = {
  id: z.string().min(1),
  role: z.string().min(1),
  approval: z.enum(['none', 'tester', 'host', 'both']).optional(),
  why: z.string().optional(),
  always: z.boolean().optional(),
  continueOnFail: z.boolean().optional(),
  skipPart: z.boolean().optional(),
  timeout: z.string().optional(),
  halt: z.boolean().optional(),
  save: z.record(z.string(), z.string()).optional(),
};

const stepSchema = z.strictObject({
  ...commonStep,
  action: z.string().optional(),
  args: record.optional(),
  refused: z.string().min(1).optional(),
  expect: z
    .union([
      z.strictObject({ event: z.string(), match: record, within: z.string(), hold: z.string().optional() }),
      z.strictObject({
        state: z.string(),
        args: record,
        match: record,
        within: z.string(),
        hold: z.string().optional(),
      }),
    ], {
      error:
        'an event expect takes event, match and within; a state expect takes state, args, match and within',
    })
    .optional(),
  human: z
    .strictObject({
      ask: z.string(),
      answers: z.array(z.union([z.string(), z.strictObject({ label: z.string(), means: z.string() })])).min(1),
      pass: z.string().optional(),
      after: z.string().optional(),
      do: doList,
    })
    .optional(),
  agent: z.strictObject({ instruction: z.string(), tools: z.array(z.string()) }).optional(),
  ready: z
    .strictObject({
      where: z.string().min(1),
      watch: z.string().min(1),
      title: z.string().min(1).max(60).optional(),
      do: doList,
    })
    .optional(),
});

const probeSchema = z.strictObject({
  id: z.string().min(1),
  file: z.string(),
  pattern: z.string(),
  maxLines: z.number(),
});

/**
 * What's wrong with a probe's file, line count or pattern, as `field: problem`, or null. The
 * package parser and the driver both check probes with it, so a package that parses can collect.
 */
export function probeProblem(
  probe: { file?: unknown; pattern: string; maxLines?: unknown },
  logFiles: readonly string[],
): string | null {
  if (typeof probe.file !== 'string' || !logFiles.includes(probe.file)) return `file: unknown log file "${String(probe.file)}"`;
  const n = probe.maxLines;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_PROBE_LINES) {
    return `maxLines: must be a whole number from 1 to ${MAX_PROBE_LINES}`;
  }
  if (probe.pattern.length > MAX_PATTERN_CHARS) return `pattern: longer than ${MAX_PATTERN_CHARS} characters`;
  try {
    new RegExp(probe.pattern);
  } catch {
    return 'pattern: doesn’t compile';
  }
  return null;
}

const packageSchema = z.strictObject({
  format: z.string(),
  id: z.string().min(1),
  title: z.string().min(1),
  minAppVersion: z.string().optional(),
  added: z.string().min(1).optional(),
  updated: z.string().min(1).optional(),
  requiresFlag: z.string().min(1).optional(),
  roles: z.record(
    z.string(),
    z.strictObject({
      who: z.enum(['developer', 'tester']),
      count: z.number().int().min(1).optional(),
      destroys: z.array(z.string().min(1).max(80)).min(1).max(8).optional(),
      keeps: z.array(z.string().min(1).max(80)).min(1).max(8).optional(),
    }),
  ),
  logs: z.array(z.unknown()).default([]),
  steps: z.array(z.unknown()),
});

function zodErrors(prefix: string, error: z.ZodError): string[] {
  return error.issues.flatMap((i) => {
    const path = i.path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${String(p)}`)).join('').replace(/^\./, '');
    const where = path ? (prefix ? `${prefix}.${path}` : path) : prefix;
    if (i.code === 'unrecognized_keys') return i.keys.map((k) => `${where}: unknown key "${k}"`);
    return [`${where}: ${i.message}`];
  });
}

export function stepKind(step: TestStep): 'action' | 'expect' | 'human' | 'agent' | 'ready' {
  return KINDS.find((k) => k in step) ?? 'action';
}

function labelOf(raw: unknown): string {
  const id = raw !== null && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined;
  return typeof id === 'string' ? ` (${id})` : '';
}

export function parseTestPackage(input: unknown, vocabulary: PackageVocabulary): ParseResult {
  const errors: string[] = [];
  const top = packageSchema.safeParse(input);
  const formatErrors = top.success ? [] : zodErrors('', top.error);
  const format = (input as { format?: unknown } | null)?.format;
  if (format !== vocabulary.format) formatErrors.unshift(`format: expected ${vocabulary.format}`);
  if (!top.success || formatErrors.length > 0) return { ok: false, errors: formatErrors };
  const data = top.data;
  if (data.requiresFlag !== undefined && !(vocabulary.flags ?? []).includes(data.requiresFlag)) {
    errors.push(`requiresFlag: unknown feature flag "${data.requiresFlag}"`);
  }
  for (const [name, role] of Object.entries(data.roles)) errors.push(...keepsProblems(name, role, vocabulary.keepScopes ?? []));

  const probes: LogProbe[] = [];
  const probeIds = new Set<string>();
  data.logs.forEach((raw, i) => {
    const prefix = `logs[${i}]${labelOf(raw)}`;
    const r = probeSchema.safeParse(raw);
    if (!r.success) {
      // Keep the id declared so steps naming this probe don't add a second error for the same fault.
      const id = (raw as { id?: unknown } | null)?.id;
      if (typeof id === 'string') probeIds.add(id);
      errors.push(...zodErrors(prefix, r.error));
      return;
    }
    const p = r.data;
    if (probeIds.has(p.id)) errors.push(`${prefix}.id: "${p.id}" is used by an earlier probe`);
    probeIds.add(p.id);
    const problem = probeProblem(p, vocabulary.logFiles);
    if (problem !== null) errors.push(`${prefix}.${problem}`);
    probes.push(p);
  });

  /** Probe ids some logs step names; a declared probe no step names would collect nothing. */
  const collected = new Set<string>();
  const ids = new Set<string>();
  const saved = new Set<string>(['run']);
  const steps: TestStep[] = [];
  /** `steps[i] (id)` for each entry of `steps`, as written in the package. */
  const stepPrefixes: string[] = [];
  const readySteps = new Map<string, { role: string; index: number; prefix: string }>();
  const namedReady = new Set<string>();
  const afterRefs: { id: string; role: string; index: number; prefix: string; ask: string }[] = [];
  data.steps.forEach((raw, i) => {
    const prefix = `steps[${i}]${labelOf(raw)}`;
    const r = stepSchema.safeParse(raw);
    if (!r.success) {
      errors.push(...zodErrors(prefix, r.error));
      return;
    }
    const s = r.data;
    let ok = true;
    const fail = (field: string, message: string): void => {
      ok = false;
      errors.push(`${prefix}${field ? `.${field}` : ''}: ${message}`);
    };

    const isActionStep = s.action !== undefined;
    const present = KINDS.filter((k) => s[k] !== undefined);
    if (present.length !== 1) fail('', 'a step has exactly one of action, expect, human, agent or ready');
    if (ids.has(s.id)) fail('id', `"${s.id}" is used by an earlier step`);
    ids.add(s.id);
    if (!Object.hasOwn(data.roles, s.role)) fail('role', `"${s.role}" isn’t in roles`);

    for (const field of ['timeout'] as const) {
      const v = s[field];
      if (v !== undefined && parseDuration(v) === null) fail(field, `"${v}" isn’t a duration`);
    }

    if (s.action !== undefined) {
      if (!vocabulary.actions.includes(s.action)) fail('action', `unknown action "${s.action}"`);
      const timeoutMs = s.timeout !== undefined ? parseDuration(s.timeout) : null;
      const floorMs = vocabulary.timeoutFloor?.(s.action, s.args ?? {}) ?? null;
      if (timeoutMs !== null && floorMs !== null && timeoutMs < floorMs) {
        fail('timeout', `"${s.timeout}" is below the ${floorMs / 1000} s ${s.action} needs`);
      }
      if (vocabulary.relaunchAction !== undefined && s.action === vocabulary.relaunchAction) {
        if (Object.values(data.roles).some((r) => r.who !== 'developer')) {
          fail('', `${s.action} runs only in packages whose roles are all developer`);
        }
        if (s.always === true) fail('always', `${s.action} can’t be always`);
        if (s.skipPart !== undefined) fail('skipPart', `${s.action} can’t take skipPart`);
        if (s.approval !== undefined && s.approval !== 'none') fail('approval', `${s.action} can’t ask for approval other than none`);
      }
      if (s.action === vocabulary.logsAction) {
        const list = s.args?.probes;
        if (!Array.isArray(list) || list.some((p) => typeof p !== 'string')) {
          fail('args', 'probes must be a list of probe ids');
        } else {
          for (const p of list as string[]) {
            collected.add(p);
            if (!probeIds.has(p)) fail('args', `probe "${p}" isn’t declared in logs`);
          }
        }
      }
    }
    if (s.expect) {
      const e = s.expect;
      if ('event' in e && !vocabulary.events.includes(e.event)) fail('expect', `unknown event "${e.event}"`);
      if ('state' in e && !vocabulary.stateQueries.includes(e.state)) {
        fail('expect', `unknown state query "${e.state}"`);
      }
      const withinMs = parseDuration(e.within);
      if (withinMs === null) fail('expect', `within "${e.within}" isn’t a duration`);
      if (e.hold !== undefined) {
        const holdMs = parseDuration(e.hold);
        if ('event' in e) fail('expect', 'only a state expect takes hold');
        else if (holdMs === null) fail('expect', `hold "${e.hold}" isn’t a duration`);
        else if (withinMs !== null && holdMs >= withinMs) fail('expect', `hold "${e.hold}" must be shorter than within "${e.within}"`);
      }
    }
    if (s.human) {
      const labels = s.human.answers.map(answerLabel);
      if (s.human.pass !== undefined && !labels.includes(s.human.pass)) fail('human', `pass "${s.human.pass}" isn’t one of the answers`);
      for (const added of [NOT_SEEN, NOT_SURE]) if (labels.includes(added)) fail('human', `"${added}" is added automatically`);
      if (s.halt === true && s.human.pass === undefined) fail('halt', 'a question with no pass answer can’t halt');
      if (s.human.after !== undefined) afterRefs.push({ id: s.human.after, role: s.role, index: i, prefix, ask: s.human.ask });
      else if (s.human.do !== undefined) fail('human.do', 'only a question with after takes do');
    }
    if (s.ready) readySteps.set(s.id, { role: s.role, index: i, prefix });
    if (s.refused !== undefined && !isActionStep) fail('refused', 'only action steps take refused');
    if (s.refused !== undefined && s.save !== undefined) fail('refused', 'a refused step has no result to save');
    if (s.halt !== undefined && s.human === undefined) fail('halt', 'only human steps take halt');
    if (s.skipPart !== undefined && s.action === undefined && s.expect === undefined) {
      fail('skipPart', 'only action and expect steps take skipPart');
    } else if (s.skipPart === true && s.continueOnFail === true) {
      fail('skipPart', 'a step takes skipPart or continueOnFail, not both');
    }
    if (s.agent) {
      for (const t of s.agent.tools) if (!vocabulary.actions.includes(t)) fail('agent', `unknown tool "${t}"`);
    }

    const isAction = s.action !== undefined;
    if (!isAction && present.length > 0) {
      if (s.args !== undefined) fail('args', 'only action steps take args');
      if (s.save !== undefined) fail('save', 'only action steps save variables');
    }
    for (const name of Object.keys(s.save ?? {})) {
      if (!isVariableName(name) || name === 'run') fail('save', `"${name}" isn’t a usable variable name`);
    }

    for (const field of ['args', 'expect', 'human', 'agent', 'ready', 'why', 'timeout'] as const) {
      if (hasStrayReference(s[field])) fail(field, '"${…" isn’t a variable reference');
      for (const name of referencedVars(s[field])) {
        if (!saved.has(name)) fail(field, `\${${name}} isn’t saved by an earlier step`);
      }
    }
    for (const name of Object.keys(s.save ?? {})) saved.add(name);

    if (s.action !== undefined && Object.hasOwn(vocabulary.requiredArgs, s.action)) {
      for (const key of vocabulary.requiredArgs[s.action]) {
        if (!s.args || !Object.hasOwn(s.args, key)) fail('args', `"${key}" is required for ${s.action}`);
      }
    }

    // Sound: ok means exactly one kind field is set, and each kind's schema matches its interface.
    if (ok) {
      steps.push(s as TestStep);
      stepPrefixes.push(prefix);
    }
  });

  // A later ready card for the role ends the part, so a question naming an older one shows on its own.
  const latestReadyBefore = (role: string, index: number): string | undefined => {
    let latest: { id: string; index: number } | undefined;
    for (const [id, r] of readySteps) {
      if (r.role === role && r.index < index && (latest === undefined || r.index > latest.index)) latest = { id, index: r.index };
    }
    return latest?.id;
  };
  // The part's card lists its questions together, so two with the same text can't be told apart.
  const asksByPart = new Map<string, Set<string>>();
  for (const ref of afterRefs) {
    const target = readySteps.get(ref.id);
    if (!target || target.index >= ref.index) {
      errors.push(`${ref.prefix}.human.after: "${ref.id}" isn’t an earlier ready step`);
    } else {
      // A wrong-role reference still counts as naming the step, so the fault is reported once.
      namedReady.add(ref.id);
      if (target.role !== ref.role) {
        errors.push(`${ref.prefix}.human.after: "${ref.id}" is for role "${target.role}"`);
      } else {
        const latest = latestReadyBefore(ref.role, ref.index);
        if (latest !== ref.id) {
          errors.push(`${ref.prefix}.human.after: "${ref.id}" isn’t the latest ready step for role "${ref.role}" ("${latest}" comes after it)`);
        }
      }
    }
    const asks = asksByPart.get(ref.id) ?? new Set<string>();
    if (asks.has(ref.ask)) errors.push(`${ref.prefix}.human.ask: another question after "${ref.id}" asks the same thing`);
    asks.add(ref.ask);
    asksByPart.set(ref.id, asks);
  }
  for (const [id, r] of readySteps) {
    if (!namedReady.has(id)) errors.push(`${r.prefix}.ready: no human step names it in after`);
  }

  errors.push(...(vocabulary.packageRules?.(steps, stepPrefixes) ?? []));
  probes.forEach((p) => {
    if (!collected.has(p.id)) {
      const i = data.logs.findIndex((raw) => (raw as { id?: unknown } | null)?.id === p.id);
      errors.push(`logs[${i}]${labelOf(data.logs[i])}.id: probe "${p.id}" is declared but no ${vocabulary.logsAction} step names it`);
    }
  });

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, pkg: { ...data, logs: probes, steps } as TestPackage };
}
