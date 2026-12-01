import { spawn } from 'node:child_process';

export type CompletedProcess = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

/**
 * Runs a child to completion while the caller's event loop keeps turning.
 *
 * A test that holds its worker's event loop for longer than vitest's 60 s worker-RPC
 * deadline (`birpc`'s `DEFAULT_TIMEOUT`) makes the worker give up on acknowledging
 * `onTaskUpdate`, and vitest reports `Error: [vitest-worker]: Timeout calling
 * "onTaskUpdate"` as an unhandled error: the run exits 1 although every test passed.
 * `spawnSync` holds that loop for the whole child, which is what a TLC model check
 * does here (`formal-dashboard-protocols` spends 70-140 s in one child, more on a
 * shared host), so a long model check has to run through this helper instead.
 */
export async function spawnToCompletion(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBufferBytes?: number } = {}
): Promise<CompletedProcess> {
  const maxBufferBytes = options.maxBufferBytes ?? 8 * 1024 * 1024;
  return await new Promise<CompletedProcess>((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env });
    let stdout = '';
    let stderr = '';
    let error: Error | undefined;
    let settled = false;
    const overflow = (stream: 'stdout' | 'stderr') => {
      error ??= new Error(`${command} exceeded ${maxBufferBytes} bytes on ${stream}`);
      child.kill('SIGKILL');
    };
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
      error ??= new Error(`${command} timed out after ${options.timeoutMs}ms`);
      child.kill('SIGKILL');
    }, options.timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > maxBufferBytes) overflow('stdout');
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
      if (stderr.length > maxBufferBytes) overflow('stderr');
    });
    child.on('error', (spawnError) => {
      error = spawnError;
      if (child.pid === undefined) settle(null, null);
    });
    // `close` rather than `exit`: it fires after the pipes are drained, so the
    // captured output is complete when the caller inspects it.
    child.on('close', (status, signal) => settle(status, signal));
    function settle(status: number | null, signal: NodeJS.Signals | null) {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, ...(error === undefined ? {} : { error }) });
    }
  });
}
