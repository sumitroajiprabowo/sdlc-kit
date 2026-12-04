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
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, content, 'utf8');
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
