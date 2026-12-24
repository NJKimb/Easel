// Slows down whoever keeps guessing: so many tries in a while, for each name they are counted under.

import { isIPv6 } from "node:net";

/** Names to keep before the ones that have run out are swept away, and at the very most. */
const SWEEP_ABOVE = 10_000;
const MOST = 100_000;
const SWEEP_EVERY_MS = 60_000;

export class Limiter {
  private readonly tries = new Map<string, { count: number; until: number }>();
  private sweptAt = -Infinity;

  constructor(private readonly windowMs: number) {}

  /** Count a try. False if there have been more than `max` in this window. */
  allow(name: string, max: number, now = Date.now()): boolean {
    if (this.tries.size > SWEEP_ABOVE && now - this.sweptAt >= SWEEP_EVERY_MS) {
      this.sweptAt = now;
      for (const [k, t] of this.tries) if (t.until <= now) this.tries.delete(k);
    }
    const known = this.tries.get(name);
    if (!known || known.until <= now) {
      // the first name in a Map is the one that has been there longest
      if (!known && this.tries.size >= MOST) this.tries.delete(this.tries.keys().next().value!);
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

/**
 * What to count a visitor's address under. A home gets a whole /64 of IPv6 addresses to pick from,
 * so those count as one, and an IPv4 address counts as itself however it is written.
 */
export function network(address: string): string {
  const bare = address.split("%")[0];
  if (!isIPv6(bare)) return address;
  const full = new URL(`http://[${bare}]`).hostname.slice(1, -1); // the shortest way to write it
  const v4 = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(full);
  if (v4) return v4.slice(1).flatMap((part) => [parseInt(part, 16) >> 8, parseInt(part, 16) & 255]).join(".");
  const [head, tail] = full.split("::").map((side) => side.split(":").filter(Boolean));
  const groups = tail ? [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return `${groups.slice(0, 4).join(":")}::/64`;
}
