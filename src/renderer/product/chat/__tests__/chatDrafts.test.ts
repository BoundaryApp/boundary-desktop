import { afterEach, describe, expect, it } from 'vitest';
import { chatDraftCount, resetChatDraftsForTests, writeChatDraft } from '../chatDrafts';

afterEach(() => resetChatDraftsForTests());

describe('chatDraftCount', () => {
  it('counts one draft stored under several ids once', () => {
    writeChatDraft(['a', 'b', 'c'], 'half a thought');
    expect(chatDraftCount()).toBe(1);
  });

  it('counts different drafts, and nothing once they are cleared', () => {
    writeChatDraft(['a'], 'one');
    writeChatDraft(['b', 'c'], 'two');
    expect(chatDraftCount()).toBe(2);
    writeChatDraft(['a'], '');
    writeChatDraft(['b', 'c'], '');
    expect(chatDraftCount()).toBe(0);
  });
});
