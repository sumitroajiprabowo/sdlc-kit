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

/** Validate that a run state revision is undefined (legacy = 0) or a non-negative safe integer. */
export function assertSafeRev(rev: unknown, context: string): number {
  if (rev === undefined) return 0;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0) {
    throw new Error(`Invalid rev in ${context}: expected a non-negative safe integer, got ${String(rev)}`);
  }
  return rev;
}

/** Candidate validity for a revision marker: plain JSON object, has `steps` object, and `rev === expectedRev`. */
export function isRunStateCandidate(
  val: unknown,
  expectedRev: number,
): val is Record<string, unknown> & { rev: number } {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  return obj.rev === expectedRev && typeof obj.steps === 'object' && obj.steps !== null && !Array.isArray(obj.steps);
}

/** True for a regular file that is not a symlink (avoids following symlinks or blocking on FIFOs). */
export function isPlainFile(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/**
 * Validate `run.revs` directory via `lstatSync`: returns `true` if it exists and is a real directory,
 * `false` if it does not exist (`ENOENT`), and throws a clear error if it is a symlink or not a directory.
 */
export function assertSafeRevsDir(revsDir: string): boolean {
  try {
    const st = fs.lstatSync(revsDir);
    if (st.isSymbolicLink()) {
      throw new Error(`${revsDir} is a symlink; refusing to access run.revs through a symlink`);
    }
    if (!st.isDirectory()) {
      throw new Error(`${revsDir} is not a directory`);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Try reading a single revision marker file (`run.revs/<expectedRev>.json`). */
export function tryReadRevMarker<T = Record<string, unknown> & { rev: number }>(
  filePath: string,
  expectedRev: number,
): { exists: boolean; state: T | null } {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return { exists: true, state: null };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, state: null };
    throw err;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, state: null };
    throw err;
  }
  if (!raw.trim()) return { exists: true, state: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRunStateCandidate(parsed, expectedRev)) return { exists: true, state: parsed as T };
  } catch {
    // unparsable marker: treat as incomplete
  }
  return { exists: true, state: null };
}

/**
 * Scan `run.revs/` downward from the highest-numbered `<n>.json` marker until one parses
 * as a complete valid state with matching `rev`. Propagates non-ENOENT filesystem errors.
 */
function findHighestCompleteRevMarker<T>(revsDir: string): { state: T; rev: number } | null {
  if (!assertSafeRevsDir(revsDir)) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(revsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const revs: number[] = [];
  for (const entry of entries) {
    const m = /^(\d+)\.json$/.exec(entry);
    if (!m?.[1]) continue;
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n >= 1) revs.push(n);
  }
  revs.sort((a, b) => b - a);
  for (const rev of revs) {
    const res = tryReadRevMarker<T>(path.join(revsDir, `${rev}.json`), rev);
    if (res.state) return { state: res.state, rev };
  }
  return null;
}

/** Whether `run.revs/` contains any `<n>.json` revision marker file. */
export function hasAnyRevMarker(taskDir: string): boolean {
  const revsDir = path.join(taskDir, 'run.revs');
  if (!assertSafeRevsDir(revsDir)) return false;
  try {
    for (const entry of fs.readdirSync(revsDir)) {
      if (/^\d+\.json$/.test(entry)) return true;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return false;
}

/** Whether a task directory has either a plain `run.json` or an initial plain `run.revs/1.json` marker. */
export function hasRunState(taskDir: string): boolean {
  if (isPlainFile(path.join(taskDir, 'run.json'))) return true;
  const revsDir = path.join(taskDir, 'run.revs');
  try {
    const st = fs.lstatSync(revsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch {
    return false;
  }
  return isPlainFile(path.join(revsDir, '1.json'));
}

/**
 * Internal refresh of `run.json` without ever following symlinks.
 * Returns any higher-revision state observed in `run.json` so callers never return a rev lower than observed.
 */
function refreshRunJsonInternal(
  taskDir: string,
  payload: string,
  rev: number,
): { state: Record<string, unknown>; rev: number } | null {
  const runPath = path.join(taskDir, 'run.json');
  try {
    let mode: number | undefined;
    let runExists = false;
    try {
      const st = fs.lstatSync(runPath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      mode = st.mode & 0o777;
      runExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
    if (mode === undefined && rev >= 1) {
      try {
        const revSt = fs.lstatSync(path.join(taskDir, 'run.revs', `${rev}.json`));
        if (!revSt.isSymbolicLink() && revSt.isFile()) {
          mode = revSt.mode & 0o777;
        }
      } catch {
        // marker unavailable; fall back to default mode
      }
    }

    if (runExists) {
      try {
        const cur = readJsonFile<Record<string, unknown>>(runPath);
        if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
        const curRev = cur.rev === undefined ? 0 : cur.rev;
        if (typeof curRev !== 'number' || !Number.isSafeInteger(curRev) || curRev < 0) return null;
        if (curRev >= rev) {
          return { state: cur, rev: curRev };
        }
      } catch (err) {
        // Only overwrite if run.json disappeared; never clobber a plain run.json whose content/rev is unreadable.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
    }

    // Re-check lstat right before writing; renameSync replaces runPath itself and never writes through a symlink.
    try {
      const st2 = fs.lstatSync(runPath);
      if (st2.isSymbolicLink() || !st2.isFile()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }

    const tmp = path.join(taskDir, `.run.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, payload, { encoding: 'utf8', flag: 'wx', mode: mode ?? 0o666 });
      if (mode !== undefined) fs.chmodSync(tmp, mode);
      fs.renameSync(tmp, runPath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  } catch {
    // best effort
  }
  return null;
}

/**
 * Best-effort refresh of `run.json` after roll-forward or publish.
 * Re-reads `run.json` right before writing so a delayed refresh never regresses a newer revision,
 * and refuses to write through a symlinked `run.json`.
 */
export function refreshRunJsonBestEffort(taskDir: string, payload: string, rev: number): void {
  refreshRunJsonInternal(taskDir, payload, rev);
}

const MAX_ROLL_OBSERVATION_LOOPS = 32;
const MAX_RUN_JSON_READ_ATTEMPTS = 4;

/**
 * Read run state from `taskDir` without depending on `run.json` being fresh:
 * starts from the highest-numbered complete valid marker in `run.revs/` or `run.json`
 * (whichever has the higher rev; on equal rev, `run.json` wins so manual edits survive),
 * then rolls forward through any `run.revs/<k+1>.json` markers
 * and refreshes `run.json` on a best-effort basis without ever regressing it or overwriting equal-rev edits.
 * Transient read/parse errors on a plain `run.json` are retried and fail closed rather than silently falling back
 * to a marker (marker fallback is allowed only when `run.json` is absent, a symlink, or strictly lower rev).
 * Throws an ENOENT Error when neither `run.json` nor any complete marker exists.
 */
export function readRunStateRolled<T extends { rev?: number } = Record<string, unknown> & { rev?: number }>(
  taskDir: string,
  opts: { plainFilesOnly?: boolean } = {},
): T {
  const runPath = path.join(taskDir, 'run.json');
  const revsDir = path.join(taskDir, 'run.revs');

  let bestState: unknown;
  let bestRev = -1;
  let hasBest = false;
  let hasRunJson = false;
  let allowMarkerFallback = false;

  let runJsonErr: unknown;
  let parsedRunJson: unknown;
  let hasParsedRunJson = false;
  for (let attempt = 0; attempt < MAX_RUN_JSON_READ_ATTEMPTS; attempt++) {
    runJsonErr = undefined;
    let isPlain = false;
    try {
      const st = fs.lstatSync(runPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        hasRunJson = false;
        allowMarkerFallback = true;
        break;
      }
      isPlain = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        hasRunJson = false;
        allowMarkerFallback = true;
        break;
      }
      if (opts.plainFilesOnly) {
        hasRunJson = false;
        allowMarkerFallback = true;
        break;
      }
      runJsonErr = err;
      continue;
    }

    if (isPlain) {
      hasRunJson = true;
      try {
        parsedRunJson = readJsonFile<unknown>(runPath);
        hasParsedRunJson = true;
        runJsonErr = undefined;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          hasRunJson = false;
          allowMarkerFallback = true;
          runJsonErr = undefined;
          break;
        }
        runJsonErr = err;
      }
    }
  }

  if (hasParsedRunJson) {
    if (!parsedRunJson || typeof parsedRunJson !== 'object' || Array.isArray(parsedRunJson)) {
      return parsedRunJson as T;
    }
    bestRev = assertSafeRev((parsedRunJson as Record<string, unknown>).rev, runPath);
    bestState = parsedRunJson;
    hasBest = true;
  } else if (runJsonErr !== undefined && !allowMarkerFallback) {
    // Plain run.json exists with unknown content after retries: fail closed so an equal-rev manual edit is never lost.
    throw runJsonErr;
  }

  let needsRefresh = false;
  const highestMarker = findHighestCompleteRevMarker<T>(revsDir);
  if (highestMarker && (!hasBest || highestMarker.rev > bestRev)) {
    needsRefresh = true;
    bestState = highestMarker.state;
    bestRev = highestMarker.rev;
    hasBest = true;
  }

  for (let pass = 0; pass < MAX_ROLL_OBSERVATION_LOOPS; pass++) {
    let adopted = pass === 0 && needsRefresh;
    let k = hasBest ? bestRev : 0;

    if (assertSafeRevsDir(revsDir)) {
      for (;;) {
        if (!Number.isSafeInteger(k + 1)) break;
        const next = k + 1;
        const res = tryReadRevMarker<T>(path.join(revsDir, `${next}.json`), next);
        if (!res.state) break;
        bestState = res.state;
        bestRev = next;
        k = next;
        hasBest = true;
        adopted = true;
      }
    }

    if (!hasRunJson && !hasBest) {
      const err = new Error(`run.json not found in ${taskDir}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }

    if (!adopted) break;

    const observed = refreshRunJsonInternal(taskDir, `${JSON.stringify(bestState, null, 2)}\n`, bestRev);
    if (!observed) break;

    if (observed.rev > bestRev) {
      bestState = observed.state;
      bestRev = observed.rev;
      hasBest = true;
    } else if (observed.rev === bestRev) {
      // Equal rev in run.json: preserve its content (including any manual edit) without overwriting it.
      bestState = observed.state;
      break;
    }
  }

  return bestState as T;
}
