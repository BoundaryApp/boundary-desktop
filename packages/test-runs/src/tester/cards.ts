export type Card =
  | { id: string; kind: 'start'; developer: string; title: string; channelName: string; asks: number; minutes: number; supervised: number; lines: string[]; destroys?: string[];
      /** The steps that will ask this machine to allow them, by their `why`; absent when none will. Its presence offers `allowed-steps`. */
      steps?: string[] }
  | {
      id: string;
      kind: 'destructive';
      developer: string;
      title: string;
      /** `keeps` names what a backup puts back when the run ends, as the store names it. */
      areas: { where: string; items: string[]; keeps?: string[] }[];
      /** What the backup copies: `everything` the host holds, or `only` the kept scopes. */
      backup?: 'everything' | 'only';
    }
  | { id: string; kind: 'approval'; developer: string; text: string; why?: string }
  | {
      id: string;
      kind: 'question';
      developer: string;
      /** The package step asking; matches a ready card's `questions[].step` so picks made early carry over. */
      step: string;
      ask: string;
      answers: string[];
      means?: Record<string, string>;
      /** The ready step this question waits on. */
      after?: string;
      do?: string[];
    }
  | {
      id: string;
      kind: 'ready';
      developer: string;
      step: string;
      where: string;
      watch: string;
      title?: string;
      do?: string[];
      questions?: { step: string; ask: string; answers: string[] }[];
    };

export type CardInput =
  | Omit<Extract<Card, { kind: 'start' }>, 'id'>
  | Omit<Extract<Card, { kind: 'destructive' }>, 'id'>
  | Omit<Extract<Card, { kind: 'approval' }>, 'id'>
  | Omit<Extract<Card, { kind: 'question' }>, 'id'>
  | Omit<Extract<Card, { kind: 'ready' }>, 'id'>;
