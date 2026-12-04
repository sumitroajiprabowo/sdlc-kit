import { type ChildProcess, spawnSync } from 'node:child_process';

/**
 * Stop a spawned child: SIGTERM, then SIGKILL if it is still alive after `graceMs`.
 * On Windows the whole tree is killed, because killing a `cmd.exe /c` wrapper leaves the CLI running.
 */
export function terminateChild(child: ChildProcess, graceMs = 2000): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid !== undefined) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
  timer.unref();
  child.once('exit', () => clearTimeout(timer));
}
