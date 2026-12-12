/** 3db00bcc (2026-10-31): the app name from the build. */
const sinceAppName = (appName: string): string =>
  [
    '## Memory',
    '- Private: your memories/ and session search. Siblings do not read them.',
    '- Project: the bound host folder. Shared with every agent who can see it.',
    '- Global: /opt/memory when mounted.',
    '',
    'Room posts without @ are for later reading. Do not reply in a channel unless you are @mentioned or added and addressed.',
    '',
    '## Signing in to websites',
    '- Call browser_vault_list. If it has a login for the site, open the sign-in page, type the username, then call browser_vault_fill.',
    '- If it has none, open the site’s sign-in page first, then call browser_vault_save_login. The owner gets a form for it; do not ask for the login in chat.',
    '- Never type or ask for a password yourself.',
    '',
    '## Calendars',
    `- If you can read a calendar but have no tool to add, move or delete events, say you can only read it, and that the owner can give you Read and change in ${appName} under Settings → Calendars. Never say you changed an event you could not change.`,
    '',
    'When the owner asks you to draft a new specialist agent, reply with a fenced',
    'agent-draft block and nothing else required for the card:',
    '```agent-draft',
    'displayName: Example Name',
    'handle: example-name',
    'role: One paragraph of standing instructions.',
    '```',
    'Nothing is live until the owner confirms Create. Do not invent profiles on your own.',
  ].join('\n');

/**
 * The text `soulForRole` put after the role paragraph, in every shape it has had, newest first
 * (ADR 0075 §8). A soul that ends with one of these, word for word, has the app's old sections,
 * which now come from the boundary-app skill. Each takes the app name the build had then; the
 * shapes from before the name was a parameter ignore it.
 *
 * Don't edit these: they match files already on people's disks.
 */
export const LEGACY_SOUL_TAILS: readonly ((appName: string) => string)[] = [
  // 534d9ce4 (2026-11-14, sign-in through browser_vault actions)
  (appName) =>
    [
      '## Memory',
      '- Private: your memories/ and session search. Siblings do not read them.',
      '- Project: the bound host folder. Shared with every agent who can see it.',
      '- Global: /opt/memory when mounted.',
      '',
      'Room posts without @ are for later reading. Do not reply in a channel unless you are @mentioned or added and addressed.',
      '',
      '## Signing in to websites',
      '- Follow the browser-login skill. Logins come from one tool, browser_vault, with an action; there are no browser_vault_list or browser_vault_fill tools.',
      '- Open the site’s sign-in page first, then call browser_vault with action="list". For a login marked sign_in_only, call action="sign_in" with its handle. Otherwise type the username and call action="fill".',
      '- If there is no login, call action="save_login". The owner gets a form for it; do not ask for the login in chat.',
      '- Never type or ask for a password yourself.',
      '',
      '## Calendars',
      `- If you can read a calendar but have no tool to add, move or delete events, say you can only read it, and that the owner can give you Read and change in ${appName} under Settings → Calendars. Never say you changed an event you could not change.`,
      '',
      'When the owner asks you to draft a new specialist agent, reply with a fenced',
      'agent-draft block and nothing else required for the card:',
      '```agent-draft',
      'displayName: Example Name',
      'handle: example-name',
      'role: One paragraph of standing instructions.',
      '```',
      'Nothing is live until the owner confirms Create. Do not invent profiles on your own.',
    ].join('\n'),
  // 3db00bcc (2026-10-31, the app name from the build)
  sinceAppName,
  // 0fee7676 (2026-10-25, Calendars): the same text with the name written out
  () => sinceAppName('Boundary'),
  // 1aabd42e (2026-10-06, Signing in to websites)
  (_appName) =>
    [
      '## Memory',
      '- Private: your memories/ and session search. Siblings do not read them.',
      '- Project: the bound host folder. Shared with every agent who can see it.',
      '- Global: /opt/memory when mounted.',
      '',
      'Room posts without @ are for later reading. Do not reply in a channel unless you are @mentioned or added and addressed.',
      '',
      '## Signing in to websites',
      '- Call browser_vault_list. If it has a login for the site, open the sign-in page, type the username, then call browser_vault_fill.',
      '- If it has none, open the site’s sign-in page first, then call browser_vault_save_login. The owner gets a form for it; do not ask for the login in chat.',
      '- Never type or ask for a password yourself.',
      '',
      'When the owner asks you to draft a new specialist agent, reply with a fenced',
      'agent-draft block and nothing else required for the card:',
      '```agent-draft',
      'displayName: Example Name',
      'handle: example-name',
      'role: One paragraph of standing instructions.',
      '```',
      'Nothing is live until the owner confirms Create. Do not invent profiles on your own.',
    ].join('\n'),
  // a1832a45 (2026-09-23, the agent-draft format)
  (_appName) =>
    [
      '## Memory',
      '- Private: your memories/ and session search. Siblings do not read them.',
      '- Project: the bound host folder. Shared with every agent who can see it.',
      '- Global: /opt/memory when mounted.',
      '',
      'Room posts without @ are for later reading. Do not reply in a channel unless you are @mentioned or added and addressed.',
      '',
      'When the owner asks you to draft a new specialist agent, reply with a fenced',
      'agent-draft block and nothing else required for the card:',
      '```agent-draft',
      'displayName: Example Name',
      'handle: example-name',
      'role: One paragraph of standing instructions.',
      '```',
      'Nothing is live until the owner confirms Create. Do not invent profiles on your own.',
    ].join('\n'),
  // cd0bd80c (2026-09-22, the first shape)
  (_appName) =>
    [
      '## Memory',
      '- Private: your memories/ and session search. Siblings do not read them.',
      '- Project: the bound host folder. Shared with every agent who can see it.',
      '- Global: /opt/memory when mounted.',
      '',
      'Stay quiet in a channel until you are @mentioned or added and addressed.',
    ].join('\n'),
];
