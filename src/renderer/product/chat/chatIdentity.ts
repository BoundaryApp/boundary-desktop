/**
 * Whether two ids name the same chat. A chat can go by more than one id (a runtime id and its
 * stored id, a placeholder and its real session id), so views compare through this.
 */
export type SameChat = (a: string, b: string) => boolean;

/** Plain id equality, for a view that knows of no other ids. */
export const identitySameChat: SameChat = (a, b) => a === b;
