import type { ChildProcess } from 'node:child_process';

/** A forked child's liveness report; anything else it sends is its boundary message or result. */
export type ChildProgressMessage = { progress: string };

export function isChildProgress(value: unknown): value is ChildProgressMessage {
  return typeof (value as ChildProgressMessage | null)?.progress === 'string';
}

/**
 * How long a forked crash-image child may go without reporting progress before the parent treats it as
 * hung. The children report every plugin operation label they pass and every seam they reach, so a slow
 * host keeps reporting while a stuck child goes silent. The window is wider than the mobile fixture's
 * because these children run whole Git operations (pack import, commit, rebuild) that report nothing in
 * between, and their checkouts live on a shared filesystem.
 */
export const CHILD_STALL_MS = 60_000;

/**
 * Waits for the boundary a forked child reports once it has stopped at a durable seam.
 *
 * The child is killed only when it stops reporting progress, so the wait measures a hung child instead
 * of the host: a wall-clock budget for the whole child gave up on children that were still working
 * through their own Git and plugin steps.
 */
export async function awaitChildSeam(
  child: ChildProcess,
  label: string,
  options: { stallMs?: number } = {}
): Promise<unknown> {
  const stallMs = options.stallMs ?? CHILD_STALL_MS;
  return await new Promise<unknown>((resolve, reject) => {
    let lastProgress = 'no progress reported yet';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (error: Error | null, message?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) reject(error);
      else resolve(message);
    };
    const armStall = () => setTimeout(() => {
      child.kill('SIGKILL');
      settle(new Error(`${label}: the child reported no progress for ${stallMs}ms (last: ${lastProgress})`));
    }, stallMs);
    const onMessage = (value: unknown) => {
      if (isChildProgress(value)) {
        lastProgress = value.progress;
        clearTimeout(timer);
        timer = armStall();
        return;
      }
      settle(null, value);
    };
    const onExit = () => settle(new Error(`${label}: the child exited before reporting its boundary`));
    const onError = (error: Error) => settle(error);
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
    timer = armStall();
  });
}
