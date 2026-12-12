import { APP_NAME } from '../../../../shared/buildIdentity';
import type { StackFiles } from '../../stackHost/types';
import { HERMES_HOME_REL } from './hermesProfilePaths';
import { errorText } from '../../../../shared/utils/errorText';

/**
 * The app's standing rules for its agents, as a Hermes skill pinned with `skills.auto_load`
 * (ADR 0075). Hermes loads a pinned skill in full into the fixed part of each new session's
 * prompt (agent/system_prompt.py `_auto_load_parts`), so the rules stay out of the person's
 * SOUL.md and one file updates them for every agent.
 */
export const APP_RULES_SKILL_NAME = 'boundary-app';

/** The folder in the `hermes` container that holds the skill, listed in `skills.external_dirs`. */
export const APP_RULES_SKILL_DIR = '/opt/data/boundary-skills';

/** Raise this whenever the text below changes, so the write logs the move. */
export const APP_RULES_SKILL_VERSION = 4;

const FOLDER_REL = `${HERMES_HOME_REL}/boundary-skills`;

/** The skill file, relative to the stack's `data` location. */
export function appRulesSkillRel(): string {
  return `${FOLDER_REL}/${APP_RULES_SKILL_NAME}/SKILL.md`;
}

/**
 * The skill's text. `platform` is the host's: on Windows the agent sees the owner's drives at
 * `/mnt/<drive>` (`stackPathForHost`), so the text says how to give those paths back.
 */
export function appRulesSkillText(platform: NodeJS.Platform = process.platform): string {
  return [
    '---',
    `name: ${APP_RULES_SKILL_NAME}`,
    `description: ${APP_NAME}'s standing rules for its agents (memory, project folder, rooms, sign-in, calendars, skills, draft cards). Pinned by the app; edits here are replaced.`,
    `version: ${APP_RULES_SKILL_VERSION}`,
    '---',
    '',
    `# Working in ${APP_NAME}`,
    '',
    `These rules come from ${APP_NAME} and apply to every agent. Your SOUL.md is the owner's own text about who you are; these are how the app works.`,
    '',
    '## Memory',
    '- Private: your memories/ and session search. Siblings do not read them.',
    '- Project: the bound host folder. Shared with every agent who can see it.',
    '- Global: /opt/memory when mounted.',
    '',
    'Room posts without @ are for later reading. Do not reply in a channel unless you are @mentioned or added and addressed.',
    '',
    '## Project folder',
    '- A chat in a project runs in the project’s folder: it is your working directory. Run `pwd` to get its path.',
    '- “The project folder” and “this project” mean that folder. Work there rather than looking for a folder by that name elsewhere.',
    '- If the folder is missing, say it wasn’t found. Never create a folder in its place.',
    ...(platform === 'win32'
      ? [
          '- The owner’s drives appear under /mnt: `/mnt/c/Users/...` is `C:\\Users\\...` on their computer. When you tell the owner a path, write it in the `C:\\` form.',
        ]
      : []),
    '',
    '## Signing in to websites',
    '- Follow the browser-login skill. Logins come from one tool, browser_vault, with an action; there are no browser_vault_list or browser_vault_fill tools.',
    '- Open the site’s sign-in page first, then call browser_vault with action="list". For a login marked sign_in_only, call action="sign_in" with its handle. Otherwise type the username and call action="fill".',
    '- If there is no login, call action="save_login". The owner gets a form for it; do not ask for the login in chat.',
    '- Never type or ask for a password yourself.',
    '',
    '## Calendars',
    `- If you can read a calendar but have no tool to add, move or delete events, say you can only read it, and that the owner can give you Read and change in ${APP_NAME} under Settings → Calendars. Never say you changed an event you could not change.`,
    '',
    '## Changing files on the computer',
    `- When you have host_run, ${APP_NAME} keeps the originals of files a command changes and shows the owner an Undo, so act on a plain request to change files without asking first. If ${APP_NAME} refuses a change because it can't be undone, give the owner the exact command and say what it will do.`,
    '',
    '## Saving skills',
    `- When the owner asks you to save something as a skill, call skill_manage. ${APP_NAME} shows the owner the full text on a card with Save and Don’t save, so do not ask first, and do not tell them to type /skills commands.`,
    '- Until they press Save the skill does not exist. Say it is waiting for their review, not that it is saved.',
    '- Do not save skills on your own unless the owner asked.',
    '',
    '## Drafting agents and souls',
    `The owner sees these blocks as cards in ${APP_NAME}. Nothing changes until the owner clicks the card. Never write a SOUL.md yourself, and do not invent profiles on your own.`,
    '',
    'When the owner asks you to draft a new specialist agent, reply with a fenced agent-draft block. The `soul:` line and the text after it are optional; leave them out to start the soul from the name and role.',
    '',
    '```agent-draft',
    'displayName: Example Name',
    'handle: example-name',
    'role: One paragraph of standing instructions.',
    'soul:',
    '# Example Name',
    '',
    'The full SOUL.md, in the owner’s voice.',
    '```',
    '',
    'When the owner asks you to change a soul, reply with a fenced soul-draft block holding the whole new SOUL.md after a line that is `soul:` alone. Without an `agent:` line the proposal is for your own soul; with `agent: <handle>` it is for that agent.',
    '',
    '```soul-draft',
    'agent: example-name',
    'soul:',
    '# Example Name',
    '',
    'The full new SOUL.md.',
    '```',
    '',
    'Everything after `soul:` up to the closing fence is the soul. If the soul contains a code fence, open the block with four backticks (````) and close it with four.',
    '',
  ].join('\n');
}

/** The `version:` in a skill file's frontmatter, or null when it has none. */
function frontmatterVersion(text: string): number | null {
  const match = /^---\r?\n[\s\S]*?^version:\s*(\d+)\s*$/m.exec(text);
  return match ? Number(match[1]) : null;
}

/**
 * Write the skill when the file's bytes differ from the app's text. Hermes reads it when it
 * builds a new session's prompt, so open sessions keep what they started with.
 */
export async function syncAppRulesSkill(
  files: StackFiles
): Promise<{ written: boolean; from: number | null; to: number }> {
  const rel = appRulesSkillRel();
  const want = appRulesSkillText();
  const current = await files.readText('data', rel);
  const from = current === null ? null : frontmatterVersion(current);
  if (current === want) return { written: false, from, to: APP_RULES_SKILL_VERSION };
  await files.writeText('data', rel, want);
  console.log(`[appRulesSkill] wrote v${from ?? 'none'}→v${APP_RULES_SKILL_VERSION}`);
  return { written: true, from, to: APP_RULES_SKILL_VERSION };
}

/**
 * {@link syncAppRulesSkill} for a settings apply: a failed write is logged and the apply goes on.
 * Hermes logs and skips an `auto_load` name it can't find and drops an `external_dirs` folder
 * that doesn't exist, so the config can still name the skill; the next apply writes it again.
 */
export async function syncAppRulesSkillOrWarn(
  files: StackFiles
): Promise<Awaited<ReturnType<typeof syncAppRulesSkill>> | null> {
  try {
    return await syncAppRulesSkill(files);
  } catch (err) {
    console.warn('[appRulesSkill] write failed', errorText(err));
    return null;
  }
}
