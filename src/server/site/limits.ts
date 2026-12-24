// Slows down whoever keeps guessing: so many tries in a while, for each name they are counted under.

export class Limiter {
  private readonly tries = new Map<string, { count: number; until: number }>();

  constructor(private readonly windowMs: number) {}

  /** Count a try. False if there have been more than `max` in this window. */
  allow(name: string, max: number, now = Date.now()): boolean {
    if (this.tries.size > 10_000) for (const [k, t] of this.tries) if (t.until <= now) this.tries.delete(k);
    const known = this.tries.get(name);
    if (!known || known.until <= now) {
      this.tries.set(name, { count: 1, until: now + this.windowMs });
      return true;
    }
    known.count++;
    return known.count <= max;
  }

  forget(name: string): void {
    this.tries.delete(name);
  }
}
