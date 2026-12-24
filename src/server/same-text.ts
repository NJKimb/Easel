import { createHash, timingSafeEqual } from "node:crypto";

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Compare a secret without the time it takes giving away how much of a guess was right. */
export const sameText = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));
