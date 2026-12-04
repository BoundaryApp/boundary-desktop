export interface StandInListenerOptions {
  bootstrap?: { host: string; port: number }[];
  keyPair: { publicKey: Buffer; secretKey: Buffer };
  sshd: { host: string; port: number };
  /** Client public keys as lowercase hex, or `'any'`. */
  allowed: Set<string> | 'any';
  onClient?: (event: 'accepted' | 'refused', clientKey: string) => void;
}

export function startStandInListener(opts: StandInListenerOptions): Promise<{
  publicKey: string;
  close(): Promise<void>;
  readonly accepted: number;
  readonly refused: number;
  /** Test hook: ends the TCP side of every open connection. */
  endSshdSides(): void;
}>;
