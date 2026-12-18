/** The tester's side, in the browser: a counter, the relay connection, and the open card. */
import { createRelayTransport } from '@boundaryapp/test-runs/relay';
import type { Card } from '@boundaryapp/test-runs/tester';
import { RELAY_URL, ROOM, TOKEN, startTester, type Counter } from './host';

function element(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (!found) throw new Error(`index.html has no #${id}`);
  return found;
}

const countView = element('count');
const peerView = element('peer');
const cardView = element('card');

const counter: Counter = { value: 0, onChange: () => (countView.textContent = String(counter.value)) };

/** The card's text and its buttons, each with the answer it sends. */
function describe(card: Card): { lines: string[]; buttons: [label: string, answer: string][] } {
  const allow: [string, string][] = [
    ['Allow', 'allowed'],
    ['Decline', 'declined'],
  ];
  switch (card.kind) {
    case 'start':
      return { lines: [`${card.developer} wants to run “${card.title}” here.`, ...card.lines], buttons: allow };
    case 'destructive':
      return { lines: [`“${card.title}” deletes data:`, ...card.areas.flatMap((a) => a.items)], buttons: allow };
    case 'approval':
      return { lines: [card.text, ...(card.why ? [card.why] : [])], buttons: allow };
    case 'ready':
      return {
        lines: [`Go to: ${card.where}`, `Watch: ${card.watch}`],
        buttons: [
          ['Ready', 'ready'],
          ['Not now', 'not-now'],
        ],
      };
    case 'question':
      return { lines: [card.ask], buttons: card.answers.map((a) => [a, a]) };
  }
}

function showCards(cards: Card[], answer: (id: string, value: string) => void): void {
  cardView.replaceChildren();
  const card = cards[0];
  if (!card) return;
  const { lines, buttons } = describe(card);
  for (const line of lines) cardView.append(Object.assign(document.createElement('p'), { textContent: line }));
  for (const [label, value] of buttons) {
    const button = Object.assign(document.createElement('button'), { textContent: label });
    button.addEventListener('click', () => answer(card.id, value));
    cardView.append(button);
  }
}

const transport = await createRelayTransport({ url: RELAY_URL, room: ROOM, token: TOKEN, name: 'Browser tester' });
peerView.textContent = transport.me.peer;
startTester({ transport, counter, showCards, nameOf: (from) => transport.nameOf(from.peer) ?? 'Someone' });
