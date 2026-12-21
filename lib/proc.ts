import { type ChildProcess, spawn, spawnSync } from 'node:child_process';

/** Descendant pids of `pid` on POSIX. Empty when `pgrep` is not installed. */
function descendantPids(pid: number): number[] {
  const out = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout ?? '';
  const children = out.split('\n').map(Number).filter(Boolean);
  return children.flatMap((child) => [child, ...descendantPids(child)]);
}

function signalPids(pids: number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

/**
 * Stop a spawned child and its descendants: SIGTERM, then SIGKILL if still alive after `graceMs`.
 * The whole tree is killed, because killing a shell or `cmd.exe /c` wrapper leaves the command running.
 */
export function terminateChild(child: ChildProcess, graceMs = 2000): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid !== undefined) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  // Collected before the parent dies, because orphans are re-parented.
  const descendants = child.pid === undefined ? [] : descendantPids(child.pid);
  child.kill('SIGTERM');
  signalPids(descendants, 'SIGTERM');
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    signalPids(descendants, 'SIGKILL');
  }, graceMs);
  timer.unref();
  child.once('exit', () => clearTimeout(timer));
}

export interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  onData?: (chunk: string) => void;
  /** Run `command` as a shell command line. */
  shell?: boolean;
  windowsVerbatimArguments?: boolean;
}

export interface RunProcessResult {
  /** Exit code; 124 on timeout, 130 on abort, 1 when the process could not be spawned. */
  status: number | null;
  stdout: string;
  stderr: string;
  /** stdout and stderr in arrival order. */
  output: string;
  timedOut?: boolean;
  aborted?: boolean;
}

/**
 * Spawn a process and collect its output, stopping its whole tree on timeout or abort. Never rejects.
 * Windows `.cmd`/`.bat` shims must be resolved by the caller (`resolveSpawnCommand`).
 */
export function runProcess(command: string, args: string[], opts: RunProcessOptions): Promise<RunProcessResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({ status: 130, stdout: '', stderr: '', output: '', aborted: true });
  }
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.shell ? { shell: true } : {}),
        ...(opts.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      // e.g. a NUL byte in an argument: honor the never-reject contract.
      const message = err instanceof Error ? err.message : String(err);
      resolve({ status: 1, stdout: '', stderr: message, output: message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let output = '';
    let settled = false;

    const finish = (status: number | null, flags: { timedOut?: boolean; aborted?: boolean } = {}): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ status, stdout, stderr, output, ...flags });
    };
    const onAbort = (): void => {
      terminateChild(child);
      finish(130, { aborted: true });
    };
    const timer = setTimeout(() => {
      terminateChild(child);
      finish(124, { timedOut: true });
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled) return; // late output after timeout/abort must not leak to onData
      stdout += chunk;
      output += chunk;
      opts.onData?.(chunk);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (settled) return;
      stderr += chunk;
      output += chunk;
      opts.onData?.(chunk);
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(1);
    });
    child.on('close', (code) => finish(code));
  });
}
