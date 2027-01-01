import { describe, expect, it } from 'vitest';

/** Every value name other areas may import from Circles' renderer entry. */
const NAMES = [
  'AtMark',
  'Avatar',
  'CircleOfferAlerts',
  'CircleRowContent',
  'CircleSharingLine',
  'CircleSharingPanel',
  'CircleThread',
  'CirclesProblem',
  'CirclesProfileSection',
  'CirclesScreen',
  'DirectThread',
  'JoinForm',
  'MISSED_TEXT',
  'NameForm',
  'NotificationsSettingsSection',
  'PersonModels',
  'PlacedCallBar',
  'ProviderClaims',
  'RingCards',
  'ShareToCircleSheet',
  'YourUsage',
  'callingText',
  'circleChannel',
  'circleDraftCount',
  'circleRowUnread',
  'directPeer',
  'directSlot',
  'folderState',
  'getCallService',
  'offerProviders',
  'openCircle',
  'personEntries',
  'personName',
  'rememberChannel',
  'rereadCirclesOpen',
  'useCallCheck',
  'useCircleCall',
  'useCircleChannels',
  'useCircleChat',
  'useCircleNotificationClicks',
  'useCircleViewing',
  'useCirclesOpen',
  'useCirclesState',
  'useCirclesUnread',
  'useDirectChat',
  'useDirectUnread',
  'useOpenSlot',
  'useSharingAttention',
  'useSharingText',
];

// Each test may be the one that cold-imports the chat screen and the Circles entry (most of the
// renderer). On a busy machine that takes longer than the 5 s default.
const IMPORT_TIMEOUT = 30_000;

describe("Circles' renderer entry", () => {
  it('loads after the chat screen that imports it, with every name defined', async () => {
    // The chat screen and Circles import each other; loading it first is the order the app uses.
    await import('../../chat/WorkbenchChatScreen');
    const circles: Record<string, unknown> = await import('..');
    for (const name of NAMES) expect(circles[name], name).toBeDefined();
  }, IMPORT_TIMEOUT);

  it('exports only the names other areas use', async () => {
    const circles = await import('..');
    expect(Object.keys(circles).sort()).toEqual([...NAMES].sort());
  }, IMPORT_TIMEOUT);
});
