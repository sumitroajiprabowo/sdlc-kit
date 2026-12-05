import { type ChildProcess, spawnSync } from 'node:child_process';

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
