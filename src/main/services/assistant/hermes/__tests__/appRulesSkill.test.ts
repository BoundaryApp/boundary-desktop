import { describe, expect, it, vi } from 'vitest';
import { createFakeStackFiles } from '../../../stackHost/fakeStackFiles';
import {
  APP_RULES_SKILL_DIR,
  APP_RULES_SKILL_NAME,
  APP_RULES_SKILL_VERSION,
  appRulesSkillRel,
  appRulesSkillText,
  syncAppRulesSkill,
  syncAppRulesSkillOrWarn,
} from '../appRulesSkill';

describe('the boundary-app skill', () => {
  it('frontmatter names the skill and carries the version', () => {
    const text = appRulesSkillText();
    expect(text).toMatch(/^---\nname: boundary-app\n/);
    expect(text).toMatch(/\ndescription: .+\n/);
    expect(text).toContain(`version: ${APP_RULES_SKILL_VERSION}`);
    expect(APP_RULES_SKILL_NAME).toBe('boundary-app');
    expect(APP_RULES_SKILL_DIR).toBe('/opt/data/boundary-skills');
  });

  it('holds the rules that used to follow the role', () => {
    const text = appRulesSkillText();
    for (const s of [
      '## Memory',
      'Room posts without @',
      '## Signing in to websites',
      '## Calendars',
      '```agent-draft',
      '```soul-draft',
      'soul:',
      'agent: ',
    ]) {
      expect(text).toContain(s);
    }
  });

  it('tells an agent where calendar access is changed (calendar spec, Phase 3)', () => {
    expect(appRulesSkillText()).toContain('Settings → Calendars');
  });

  it('names only the browser_vault tool and its actions for signing in, including sign_in', () => {
    const text = appRulesSkillText();
    const section = text.slice(text.indexOf('## Signing in to websites'), text.indexOf('## Calendars'));
    // Hermes registers one tool, browser_vault (tools/browser_vault_tool.py); the rest are actions.
    expect(section).not.toMatch(/call browser_vault_/);
    for (const action of ['list', 'sign_in', 'fill', 'save_login']) expect(section).toContain(`action="${action}"`);
  });

  it('tells an agent that the owner reviews a skill write on a card (CR 0055)', () => {
    const text = appRulesSkillText();
    const section = text.slice(text.indexOf('## Saving skills'));
    expect(section).toContain('call skill_manage');
    expect(section).toContain('Save and Don’t save');
    expect(section).toContain('waiting for their review');
    expect(section).toContain('do not tell them to type /skills commands');
  });

  it('says the project folder is the working directory and never to create one (ADR 0080 §7)', () => {
    const text = appRulesSkillText('darwin');
    const section = text.slice(text.indexOf('## Project folder'), text.indexOf('## Signing in to websites'));
    expect(section).toContain('it is your working directory');
    expect(section).toContain('Run `pwd`');
    expect(section).toContain('“The project folder” and “this project” mean that folder');
    expect(section).toContain('Never create a folder in its place');
    expect(section).not.toContain('/mnt');
  });

  it('on Windows, says how a /mnt path maps to a drive path', () => {
    const text = appRulesSkillText('win32');
    const section = text.slice(text.indexOf('## Project folder'), text.indexOf('## Signing in to websites'));
    expect(section).toContain('`/mnt/c/Users/...` is `C:\\Users\\...`');
    expect(appRulesSkillText('linux')).not.toContain('/mnt/c');
  });

  it('lives under data/hermes/boundary-skills', () => {
    expect(appRulesSkillRel()).toBe('hermes/boundary-skills/boundary-app/SKILL.md');
  });

  it('syncAppRulesSkill writes only when bytes differ', async () => {
    const files = createFakeStackFiles();
    expect(await syncAppRulesSkill(files)).toEqual({ written: true, from: null, to: APP_RULES_SKILL_VERSION });
    expect(await files.readText('data', appRulesSkillRel())).toBe(appRulesSkillText());
    expect(await syncAppRulesSkill(files)).toEqual({
      written: false,
      from: APP_RULES_SKILL_VERSION,
      to: APP_RULES_SKILL_VERSION,
    });
  });

  it('reads the old version from the file it replaces', async () => {
    const files = createFakeStackFiles({
      [`data:${appRulesSkillRel()}`]: '---\nname: boundary-app\nversion: 0\n---\nold\n',
    });
    expect(await syncAppRulesSkill(files)).toEqual({ written: true, from: 0, to: APP_RULES_SKILL_VERSION });
  });
});

describe('syncAppRulesSkillOrWarn', () => {
  it('logs a failed write and returns null instead of throwing', async () => {
    const files = createFakeStackFiles();
    files.writeText = async () => {
      throw new Error('disk full');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(syncAppRulesSkillOrWarn(files)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith('[appRulesSkill] write failed', 'disk full');
    warn.mockRestore();
  });

  it('passes a successful sync through', async () => {
    const files = createFakeStackFiles();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(syncAppRulesSkillOrWarn(files)).resolves.toEqual({ written: true, from: null, to: APP_RULES_SKILL_VERSION });
    log.mockRestore();
  });
});
