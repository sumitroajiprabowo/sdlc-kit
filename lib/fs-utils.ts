import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Write a file via temp-file + rename so readers never observe a partial file.
 * Follows symlinks (e.g. a dotfiles-managed settings.json) and keeps the existing file mode.
 */
export function writeFileAtomic(file: string, content: string): void {
  let target = file;
  let mode: number | undefined;
  try {
    target = fs.realpathSync(file);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    // new file: write to the requested path with default permissions
  }
  // Unpredictable name + exclusive create: a pre-planted file or symlink is never followed or replaced,
  // and the final mode is applied at creation so content is never briefly readable with a looser one.
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', mode: mode ?? 0o666 });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Parse a JSON file, naming the file in the error when it is corrupt. */
export function readJsonFile<T>(file: string): T {
  const raw = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
