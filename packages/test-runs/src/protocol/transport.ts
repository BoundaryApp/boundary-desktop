/** Where a message goes or came from: a channel (a group, a relay room) and a peer in it. */
export interface PeerRef {
  channel: string;
  peer: string;
}

/** Carries test-run messages between the conductor and testers. */
export interface Transport {
  /** Most bytes one payload may take as JSON text. Calls, cards and reply parts are sized to fit. */
  readonly maxPayloadBytes: number;
  /** False when the transport couldn't take the message; never throws. */
  send(to: PeerRef, payload: unknown): boolean;
  /** Every test-run message this transport receives. `from.peer` is authenticated by the transport. */
  subscribe(handler: (from: PeerRef, payload: unknown) => void): () => void;
  isOnline(to: PeerRef): boolean;
}
