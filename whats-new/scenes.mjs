/** Scenes for the public release notes in this folder. Shared scenes live in scripts/release-notes-shots. */
export const SCENES = {
  // The details panel starts closed, so these open it first. The harness answers inspectRemove
  // with a Boundary-made folder holding two commits only on this Mac, so the sheet shows the
  // Trash case and its warning.
  'remove-project': {
    view: 'chat',
    steps: [
      { clickLabel: 'Show details' },
      { wait: 300 },
      { clickText: 'Project' },
      { wait: 300 },
      { clickLabel: 'Project actions' },
      { wait: 300 },
      { clickText: 'Remove project…' },
      { wait: 500 },
    ],
  },
  'project-menu': {
    view: 'chat',
    steps: [
      { clickLabel: 'Show details' },
      { wait: 300 },
      { clickText: 'Project' },
      { wait: 300 },
      { clickLabel: 'Project actions' },
      { wait: 300 },
      { press: 'ArrowDown' },
      { press: 'ArrowDown' },
      { wait: 300 },
    ],
  },
  'bitwarden-page': {
    view: 'services',
    query: 'addon=bitwarden',
    steps: [{ clickText: 'Bitwarden' }, { wait: 500 }],
  },
  // Chat history after an export, scrolled into view on Settings → Assistant.
  'export-history': {
    view: 'settings',
    query: 'history=exported',
    steps: [{ clickText: 'Assistant' }, { wait: 300 }, { scrollText: 'Import history…' }, { wait: 300 }],
  },
  // The chat inspector starts closed (ADR 0069); the screenshot's context is fresh, so nothing
  // stored opens it.
  'inspector-closed': { view: 'chat', steps: [{ wait: 500 }] },
  // Settings → Assistant, with another computer checked and found running, so the Switch
  // callout shows. The harness's stack location is invented.
  'stack-location': {
    view: 'settings',
    steps: [
      { clickText: 'Assistant' },
      { wait: 300 },
      { clickText: 'Another computer' },
      { wait: 200 },
      { fill: ['Host', 'homeserver.local'] },
      { fill: ['User', 'ada'] },
      { fill: ['Stack folder on that computer', '~/assistant'] },
      { clickText: 'Check connection' },
      { wait: 500 },
      { scrollText: 'Switch to homeserver.local' },
      { wait: 300 },
    ],
  },
  // The review sheet before an import: two agents here, one offered for creating.
  'import-review': {
    view: 'settings',
    query: 'history=review',
    steps: [{ clickText: 'Assistant' }, { wait: 500 }],
  },
  // Garden club's tab with Ada's Twenty (Jun has no access yet) and Priya's model.
  'circle-shared': {
    view: 'circles',
    query: 'shared=1',
    steps: [{ clickLabel: 'Circle details' }, { wait: 500 }, { scrollText: 'Shared' }, { wait: 300 }],
  },
  // The agent window over the Circles screen, opened from the in-app button.
  'agent-window': {
    view: 'circles',
    steps: [{ clickLabel: 'Ask Hermes' }, { wait: 600 }],
  },
  // The zone line above the message field, with Details open.
  'zone-line': {
    view: 'chat',
    steps: [{ wait: 500 }, { clickText: 'Details' }, { wait: 500 }],
  },
  // The Project tab's files, with the details panel opened first.
  'project-files': {
    view: 'chat',
    steps: [{ clickLabel: 'Show details' }, { wait: 300 }, { clickText: 'Project' }, { wait: 500 }],
  },
  // 0.0.2-rc.2. The harness is an existing install, so the left panel starts pinned; hiding it
  // and pressing the button shows it over the chat.
  'left-panel': {
    view: 'chat',
    steps: [{ clickLabel: 'Hide sidebar' }, { wait: 400 }, { clickLabel: 'Show sidebar' }, { wait: 500 }],
  },
  // The project's panel on the left and Who's here on the right.
  'whos-here': { view: 'chat', query: 'members=1', steps: [{ clickLabel: 'Show details' }, { wait: 500 }] },
  // Editor is in the project, so the menu offers Researcher and says what it would reach.
  'add-agent': {
    view: 'chat',
    query: 'members=1',
    steps: [{ clickLabel: 'Show details' }, { wait: 300 }, { clickText: 'Add an agent…' }, { wait: 500 }],
  },
  // Models from a connected OpenRouter account beside the one on this Mac.
  'inference-models': { view: 'inference', steps: [{ clickText: 'Models' }, { wait: 500 }] },
  // 0.0.2-rc.3. Settings on one page, with its search and the rows that open panels.
  'settings-page': { view: 'settings', query: 'reach=1', steps: [{ wait: 500 }] },
  // A running coding task under its tool card, with Output open.
  'coding-progress': {
    view: 'chat',
    query: 'turn=coding',
    steps: [{ wait: 1500 }, { clickText: 'Output' }, { wait: 300 }],
  },
  // A message waiting for the local model, in the chat and in the left panel.
  'held-message': { view: 'chat', query: 'turn=held', steps: [{ wait: 500 }] },
  // The sheet that confirms deleting an agent.
  'delete-agent': {
    view: 'chat',
    steps: [
      { wait: 500 },
      { clickLabel: 'Show details' },
      { wait: 300 },
      { clickLabel: 'Details for Editor' },
      { wait: 300 },
      { clickText: 'Delete agent…' },
      { wait: 500 },
    ],
  },
  // The Get started list under an empty chat.
  'get-started': { view: 'chat', query: 'scene=demo&reach=1', steps: [{ wait: 500 }] },
};
