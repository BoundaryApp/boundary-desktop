/**
 * Which runs had their destructive warning confirmed, and when. The conductor records a
 * confirmation; the host's driver reads it before any action that deletes data.
 */
export class RunConfirmations {
  private readonly runs = new Map<string, number>();

  confirm(run: string, at: number): void {
    this.runs.set(run, at);
  }

  confirmed(run: string): boolean {
    return this.runs.has(run);
  }

  at(run: string): number | null {
    return this.runs.get(run) ?? null;
  }

  drop(run: string): void {
    this.runs.delete(run);
  }
}
