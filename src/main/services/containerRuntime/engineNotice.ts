/** What this launch found about the container engine; null when nothing is wrong. */
import type { EngineNotice } from '../../../shared/types/engineNotice';

let current: EngineNotice | null = null;

export function setEngineNotice(notice: EngineNotice | null): void {
  current = notice;
}

/** Drops a warning about the user's own Docker once Boundary isn't using it. An upgrade's notice stays. */
export function clearDockerNotice(): void {
  if (current?.kind === 'docker-old' || current?.kind === 'compose-old') current = null;
}

export function getEngineNotice(): EngineNotice | null {
  return current;
}
