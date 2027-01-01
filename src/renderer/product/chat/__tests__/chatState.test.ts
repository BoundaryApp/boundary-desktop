import { describe, expect, it } from 'vitest';
import {
  chatLoadedState,
  chatMountKey,
  initialChatState,
  nextChatState,
  reloadChatState,
  type ChatAdoption,
  type ChatState,
} from '../chatState';
import type { HermesChatMessage } from '../../../../shared/types/hermesChat';

const msgs = (text: string): HermesChatMessage[] =>
  [{ role: 'user', content: text }] as unknown as HermesChatMessage[];

const A = msgs('a');
const B = msgs('b');

const readyA: ChatState = {
  chatId: 'a',
  status: 'ready',
  history: A,
  refreshed: null,
  mountId: 'a',
  composer: 0,
  load: 1,
};
const refreshingA: ChatState = { ...readyA, status: 'refreshing', load: 2 };
const loadingA: ChatState = { ...initialChatState('a'), load: 1 };
const newChat: ChatState = { ...initialChatState(null), load: 3 };

describe('nextChatState', () => {
  const cases: {
    name: string;
    prev: ChatState;
    nextId: string | null;
    adoption: ChatAdoption | null;
    expected: ChatState | 'same';
  }[] = [
    { name: 'same chat', prev: readyA, nextId: 'a', adoption: null, expected: 'same' },
    { name: 'same new chat', prev: newChat, nextId: null, adoption: null, expected: 'same' },
    {
      name: 'switch to another chat loads it behind the loading screen',
      prev: { ...readyA, refreshed: B },
      nextId: 'b',
      adoption: null,
      expected: { chatId: 'b', status: 'loading', history: undefined, refreshed: null, mountId: 'a', composer: 0, load: 2 },
    },
    {
      name: 'switch away while loading starts a new load',
      prev: loadingA,
      nextId: 'b',
      adoption: null,
      expected: { chatId: 'b', status: 'loading', history: undefined, refreshed: null, mountId: 'a', composer: 0, load: 2 },
    },
    {
      name: 'switch to a new chat drops history and in-place reloads',
      prev: { ...refreshingA, refreshed: B },
      nextId: null,
      adoption: null,
      expected: { chatId: null, status: 'ready', history: undefined, refreshed: null, mountId: null, composer: 1, load: 2 },
    },
    {
      name: 'switch to a new chat while loading drops the load',
      prev: loadingA,
      nextId: null,
      adoption: null,
      expected: { chatId: null, status: 'ready', history: undefined, refreshed: null, mountId: null, composer: 1, load: 1 },
    },
    {
      name: 'a new chat adopting its id keeps the mounted runtime',
      prev: newChat,
      nextId: 'n1',
      adoption: { from: null, to: 'n1' },
      expected: { ...newChat, chatId: 'n1' },
    },
    {
      name: 'a placeholder adopting its real id keeps history and mount key',
      prev: readyA,
      nextId: 'a2',
      adoption: { from: 'a', to: 'a2' },
      expected: { ...readyA, chatId: 'a2' },
    },
    {
      name: 'adoption during an in-place reload drops the reload',
      prev: refreshingA,
      nextId: 'a2',
      adoption: { from: 'a', to: 'a2' },
      expected: { ...refreshingA, chatId: 'a2', status: 'ready' },
    },
    {
      name: 'adoption to a different id is a switch',
      prev: readyA,
      nextId: 'b',
      adoption: { from: 'a', to: 'a2' },
      expected: { chatId: 'b', status: 'loading', history: undefined, refreshed: null, mountId: 'a', composer: 0, load: 2 },
    },
    {
      name: 'adoption from another chat is a switch',
      prev: readyA,
      nextId: 'a2',
      adoption: { from: 'x', to: 'a2' },
      expected: { chatId: 'a2', status: 'loading', history: undefined, refreshed: null, mountId: 'a', composer: 0, load: 2 },
    },
    {
      name: 'adoption of a chat still loading is a switch',
      prev: loadingA,
      nextId: 'a2',
      adoption: { from: 'a', to: 'a2' },
      expected: { chatId: 'a2', status: 'loading', history: undefined, refreshed: null, mountId: 'a', composer: 0, load: 2 },
    },
  ];

  it.each(cases)('$name', ({ prev, nextId, adoption, expected }) => {
    const next = nextChatState(prev, nextId, adoption);
    if (expected === 'same') expect(next).toBe(prev);
    else expect(next).toEqual(expected);
  });
});

describe('chatMountKey', () => {
  it('stays through an adoption and changes for the next empty composer', () => {
    const adopted = nextChatState(newChat, 'n1', { from: null, to: 'n1' });
    expect(chatMountKey(adopted)).toBe(chatMountKey(newChat));
    const next = nextChatState(adopted, null, null);
    expect(chatMountKey(next)).not.toBe(chatMountKey(newChat));
    expect(next.mountId).toBeNull();
  });
});

describe('reloadChatState', () => {
  it.each([
    { name: 'on screen reloads in place', prev: readyA, expected: { ...readyA, status: 'refreshing', load: 2 } },
    { name: 'again while reloading restarts', prev: refreshingA, expected: { ...refreshingA, load: 3 } },
    { name: 'while loading restarts the load', prev: loadingA, expected: { ...loadingA, load: 2 } },
  ])('$name', ({ prev, expected }) => {
    expect(reloadChatState(prev)).toEqual(expected);
  });

  it('does nothing for a new chat', () => {
    expect(reloadChatState(newChat)).toBe(newChat);
  });
});

describe('chatLoadedState', () => {
  it.each([
    {
      name: 'first load mounts with its history',
      prev: loadingA,
      messages: A,
      expected: { ...loadingA, status: 'ready', history: A, mountId: 'a' },
    },
    {
      name: 'failed first load shows an empty chat',
      prev: loadingA,
      messages: null,
      expected: { ...loadingA, status: 'ready', history: [], mountId: 'a' },
    },
    {
      name: 'reload applies in place',
      prev: refreshingA,
      messages: B,
      expected: { ...refreshingA, status: 'ready', refreshed: B },
    },
    {
      name: 'failed reload keeps what is on screen',
      prev: { ...refreshingA, refreshed: B },
      messages: null,
      expected: { ...refreshingA, status: 'ready', refreshed: B },
    },
    {
      name: 'reload after adoption moves the mount key to the adopted id',
      prev: { ...refreshingA, chatId: 'a2' },
      messages: B,
      chatId: 'a2',
      expected: { ...refreshingA, chatId: 'a2', status: 'ready', refreshed: B, mountId: 'a2' },
    },
  ])('$name', ({ prev, messages, expected, chatId }) => {
    expect(chatLoadedState(prev, chatId ?? 'a', prev.load, messages)).toEqual(expected);
  });

  it.each([
    { name: 'another chat', prev: loadingA, chatId: 'b', load: 1 },
    { name: 'an older load', prev: loadingA, chatId: 'a', load: 0 },
    { name: 'a state with nothing loading', prev: readyA, chatId: 'a', load: 1 },
  ])('ignores a load for $name', ({ prev, chatId, load }) => {
    expect(chatLoadedState(prev, chatId, load, B)).toBe(prev);
  });
});
