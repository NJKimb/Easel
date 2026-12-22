// What the viewer remembers on this device: the theme, the sound, the last model picked.
// Storage can be missing or refuse (private windows, full disks); then nothing is remembered,
// and nothing breaks.

const PREFIX = "easel.";

export function recall(key: string): string | null {
  try {
    return localStorage.getItem(PREFIX + key);
  } catch {
    return null;
  }
}

/** Remember a value, or forget it with null. */
export function remember(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, value);
  } catch {
    /* not remembered, then */
  }
}
