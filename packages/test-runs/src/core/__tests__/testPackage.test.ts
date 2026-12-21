import { parseTestPackage, usesRelaunch } from '../testPackage';
import { FIXTURE_VOCABULARY } from './fixtureVocabulary';

const PACKAGE = {
  format: 'fixture-package/1',
  id: 'fixture',
  title: 'Fixture',
  roles: { lead: { who: 'developer' }, peer: { who: 'tester', count: 1 } },
  logs: [{ id: 'app-lines', file: 'app', pattern: 'did', maxLines: 5 }],
  steps: [
    { id: 'do', role: 'lead', action: 'app.do', args: { thing: 'x' }, save: { made: 'id' } },
    { id: 'seen', role: 'peer', expect: { event: 'app.event', match: { id: '${made}' }, within: '10s' } },
    { id: 'state', role: 'peer', expect: { state: 'app.state', args: {}, match: { ok: true }, within: '5s' } },
    { id: 'ask', role: 'peer', human: { ask: 'Did it show?', answers: ['Yes', 'No'], pass: 'Yes' } },
    { id: 'logs', role: 'peer', action: 'logs.collect', args: { probes: ['app-lines'] } },
  ],
};

type Json = Record<string, unknown>;
const pkg = (): Json => structuredClone(PACKAGE) as unknown as Json;
const steps = (p: Json) => p.steps as Json[];
const errors = (x: unknown): string[] => {
  const r = parseTestPackage(x, FIXTURE_VOCABULARY);
  return 'errors' in r ? r.errors : [];
};

describe('parseTestPackage with a host vocabulary', () => {
  it('applies only the host’s own timeout floors: none when the vocabulary gives none', () => {
    const vocabulary = { ...FIXTURE_VOCABULARY, actions: [...FIXTURE_VOCABULARY.actions, 'model.send'] };
    const pkg = (timeout: string) => ({
      format: 'fixture-package/1',
      id: 'p',
      title: 'P',
      roles: { lead: { who: 'developer' } },
      logs: [] as string[],
      steps: [{ id: 'send', role: 'lead', action: 'model.send', args: {}, timeout }],
    });
    expect(parseTestPackage(pkg('5s'), vocabulary)).toMatchObject({ ok: true });
    const floored = { ...vocabulary, timeoutFloor: (action: string) => (action === 'model.send' ? 60_000 : null) };
    expect(parseTestPackage(pkg('5s'), floored)).toMatchObject({ ok: false, errors: ['steps[0] (send).timeout: "5s" is below the 60 s model.send needs'] });
  });

  it('accepts a package that names only the host’s actions, queries, events and logs', () => {
    expect(errors(pkg())).toEqual([]);
  });

  it('refuses a package written for another host’s action', () => {
    const p = pkg();
    steps(p)[0].action = 'circle.create';
    expect(errors(p).join('\n')).toMatch(/circle\.create/);
  });

  it('refuses an unknown state query, event and log file', () => {
    const p = pkg();
    (steps(p)[1].expect as Json).event = 'chat.message';
    (steps(p)[2].expect as Json).state = 'chat.messages';
    (p.logs as Json[])[0].file = 'circles-diagnostics';
    const text = errors(p).join('\n');
    expect(text).toMatch(/chat\.message\b/);
    expect(text).toMatch(/chat\.messages/);
    expect(text).toMatch(/circles-diagnostics/);
  });

  it('refuses a package in another format', () => {
    const p = pkg();
    p.format = 'boundary-test-package/1';
    expect(errors(p).length).toBeGreaterThan(0);
  });

  it('refuses an action missing an argument the host requires', () => {
    const p = pkg();
    steps(p)[0].args = {};
    expect(errors(p).join('\n')).toMatch(/thing/);
  });
});

describe('parseTestPackage with a relaunch action', () => {
  const relaunchPackage = (step: Json = {}): Json => ({
    format: 'fixture-package/1',
    id: 'p',
    title: 'P',
    roles: { lead: { who: 'developer' } },
    logs: [],
    steps: [
      { id: 'do', role: 'lead', action: 'app.do', args: { thing: 'x' } },
      { id: 'quit-now', role: 'lead', action: 'app.relaunch', args: {}, ...step },
    ],
  });

  it('a relaunch step in a package with a tester role is refused', () => {
    const p = relaunchPackage();
    (p.roles as Json).peer = { who: 'tester', count: 1 };
    expect(errors(p)).toEqual(['steps[1] (quit-now): app.relaunch runs only in packages whose roles are all developer']);
  });

  it('a relaunch step can’t be always', () => {
    expect(errors(relaunchPackage({ always: true })).join('\n')).toMatch(/steps\[1\] \(quit-now\)\.always: app\.relaunch can’t be always/);
  });

  it('a relaunch step can’t take skipPart', () => {
    expect(errors(relaunchPackage({ skipPart: true })).join('\n')).toMatch(/skipPart: app\.relaunch can’t take skipPart/);
  });

  it('a relaunch step can’t ask for approval other than none', () => {
    expect(errors(relaunchPackage({ approval: 'host' })).join('\n')).toMatch(/approval: app\.relaunch can’t ask for approval other than none/);
    expect(errors(relaunchPackage({ approval: 'none' }))).toEqual([]);
  });

  it('a relaunch package with only developer roles parses', () => {
    const r = parseTestPackage(relaunchPackage(), FIXTURE_VOCABULARY);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) {
      expect(usesRelaunch(r.pkg, FIXTURE_VOCABULARY)).toBe(true);
      expect(usesRelaunch({ steps: [r.pkg.steps[0]] }, FIXTURE_VOCABULARY)).toBe(false);
    }
  });
});
