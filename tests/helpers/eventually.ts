// Captured at import, so a case that fakes timers cannot freeze the wait itself.
const realSetTimeout = globalThis.setTimeout;

/**
 * Waits for a state, never for a duration.
 *
 * `check` runs until it returns something other than `false` without throwing, and its
 * value is returned; a failing assertion inside `check` counts as "not yet". There is no
 * deadline here on purpose: a case's verdict must be the same on any host, so the only
 * clock is vitest's `testTimeout`, a hang guard. A slow host makes the wait longer, never
 * different.
 *
 * Prefer awaiting the promise or event the code under test exposes; this is for state the
 * code makes observable but does not announce.
 */
export async function eventually<T>(check: () => T | Promise<T>): Promise<Exclude<T, false>> {
  for (;;) {
    try {
      const value = await check();
      if (value !== false) return value as Exclude<T, false>;
    } catch {
      // Not there yet.
    }
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
}
