import readline from 'node:readline';
import { createInterface } from 'node:readline/promises';

export class SetupCancelledError extends Error {
  constructor(message = 'Setup cancelled by user.') {
    super(message);
    this.name = 'SetupCancelledError';
  }
}

export interface AnsiStyle {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
}

const IDENTITY = (s: string): string => s;

/**
 * Create ANSI color/style helpers that automatically disable when `enabled` is false or `NO_COLOR` is set.
 */
export function createStyle(enabled: boolean): AnsiStyle {
  if (!enabled || process.env.NO_COLOR !== undefined) {
    return {
      bold: IDENTITY,
      dim: IDENTITY,
      cyan: IDENTITY,
      green: IDENTITY,
      yellow: IDENTITY,
      red: IDENTITY,
    };
  }
  return {
    bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
    dim: (s: string) => `\x1b[2m${s}\x1b[22m`,
    cyan: (s: string) => `\x1b[36m${s}\x1b[39m`,
    green: (s: string) => `\x1b[32m${s}\x1b[39m`,
    yellow: (s: string) => `\x1b[33m${s}\x1b[39m`,
    red: (s: string) => `\x1b[31m${s}\x1b[39m`,
  };
}

/**
 * Return true only when both input and output streams are interactive TTYs.
 */
export function isInteractiveTty(
  input: { isTTY?: boolean } = process.stdin,
  output: { isTTY?: boolean } = process.stdout,
): boolean {
  return Boolean(input.isTTY && output.isTTY);
}

function skipCsiSequence(s: string, start: number): number {
  if (s.charCodeAt(start) !== 0x1b || s.charCodeAt(start + 1) !== 0x5b) return start;
  let i = start + 2;
  while (i < s.length) {
    const code = s.charCodeAt(i);
    if (code >= 0x40 && code <= 0x7e) return i + 1;
    i += 1;
  }
  return s.length;
}

/**
 * Strip ANSI CSI escape sequences so visible terminal column width can be measured accurately.
 */
export function stripAnsi(s: string): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const next = skipCsiSequence(s, i);
    if (next !== i) {
      i = next;
      continue;
    }
    out += s[i] ?? '';
    i += 1;
  }
  return out;
}

/**
 * Truncate a string to at most `maxCols` visible characters while preserving ANSI CSI codes cleanly.
 */
export function truncateAnsi(s: string, maxCols: number): string {
  const limit = Math.max(1, maxCols);
  if (displayWidth(s) <= limit) return s;

  let out = '';
  let visible = 0;
  let hasAnsi = false;
  let i = 0;
  const target = limit > 1 ? limit - 1 : 0;

  while (i < s.length) {
    const next = skipCsiSequence(s, i);
    if (next !== i) {
      out += s.slice(i, next);
      hasAnsi = true;
      i = next;
      continue;
    }
    const cp = s.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const w = charWidth(cp);
    if (visible + w > target) break;
    out += ch;
    visible += w;
    i += ch.length;
  }

  const suffix = limit > 1 ? '…' : '';
  return hasAnsi ? `${out}\x1b[0m${suffix}` : `${out}${suffix}`;
}

/**
 * Count total physical terminal rows occupied by logical lines at a given column width.
 */
/** Terminal cell width of one code point: 2 for East-Asian wide and emoji ranges, 0 for combining marks. */
export function charWidth(cp: number): number {
  if (cp === 0 || (cp >= 0x300 && cp <= 0x36f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Terminal cell width of a string (ANSI sequences ignored). */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of stripAnsi(s)) w += charWidth(ch.codePointAt(0) ?? 0);
  return w;
}

export function countVisualRows(lines: string[], columns: number): number {
  const width = Math.max(1, columns);
  let rows = 0;
  for (const line of lines) {
    const len = displayWidth(line);
    rows += Math.max(1, Math.ceil(len / width));
  }
  return rows;
}

export interface SelectOption {
  label: string;
  value: string;
  hint?: string;
}

export interface SelectState {
  options: SelectOption[];
  filtered: SelectOption[];
  cursor: number;
  scrollOffset: number;
  filter: string;
  maxVisible: number;
}

export type SelectAction =
  | { type: 'move'; delta: number }
  | { type: 'filter_char'; ch: string }
  | { type: 'filter_backspace' }
  | { type: 'filter_clear' }
  | { type: 'submit' }
  | { type: 'cancel' };

function clampScroll(cursor: number, scrollOffset: number, total: number, maxVisible: number): number {
  if (total <= maxVisible) return 0;
  let next = scrollOffset;
  if (cursor < next) next = cursor;
  if (cursor >= next + maxVisible) next = cursor - maxVisible + 1;
  return Math.max(0, Math.min(next, total - maxVisible));
}

/**
 * Initialize a scrollable, filterable select state.
 */
export function createSelectState(options: SelectOption[], defaultIndex = 0, maxVisible = 10): SelectState {
  const safeMax = Math.max(1, maxVisible);
  const clamped = options.length === 0 ? 0 : Math.max(0, Math.min(defaultIndex, options.length - 1));
  return {
    options,
    filtered: options,
    cursor: clamped,
    scrollOffset: clampScroll(clamped, 0, options.length, safeMax),
    filter: '',
    maxVisible: safeMax,
  };
}

function applyFilter(options: SelectOption[], filter: string): SelectOption[] {
  if (!filter) return options;
  const q = filter.toLowerCase();
  return options.filter((o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
}

/**
 * Pure state reducer for arrow-key select navigation, live filtering, submit, and cancel.
 */
export function reduceSelectState(
  state: SelectState,
  action: SelectAction,
): { state: SelectState; done?: { value: string; label: string } | 'cancelled' } {
  switch (action.type) {
    case 'move': {
      const len = state.filtered.length;
      if (len === 0) return { state };
      const nextCursor = (((state.cursor + action.delta) % len) + len) % len;
      const nextScroll = clampScroll(nextCursor, state.scrollOffset, len, state.maxVisible);
      return { state: { ...state, cursor: nextCursor, scrollOffset: nextScroll } };
    }
    case 'filter_char': {
      const nextFilter = state.filter + action.ch;
      const filtered = applyFilter(state.options, nextFilter);
      return {
        state: { ...state, filter: nextFilter, filtered, cursor: 0, scrollOffset: 0 },
      };
    }
    case 'filter_backspace': {
      if (!state.filter) return { state };
      const nextFilter = state.filter.slice(0, -1);
      const filtered = applyFilter(state.options, nextFilter);
      return {
        state: { ...state, filter: nextFilter, filtered, cursor: 0, scrollOffset: 0 },
      };
    }
    case 'filter_clear': {
      if (!state.filter) return { state };
      return {
        state: { ...state, filter: '', filtered: state.options, cursor: 0, scrollOffset: 0 },
      };
    }
    case 'submit': {
      const chosen = state.filtered[state.cursor];
      if (!chosen) return { state };
      return { state, done: { value: chosen.value, label: chosen.label } };
    }
    case 'cancel': {
      if (state.filter) {
        return {
          state: { ...state, filter: '', filtered: state.options, cursor: 0, scrollOffset: 0 },
        };
      }
      return { state, done: 'cancelled' };
    }
  }
}

/**
 * Render lines for the interactive select menu (pure function for deterministic testing).
 */
export function renderSelectLines(title: string, state: SelectState, color = false, maxCols?: number): string[] {
  const st = createStyle(color);
  const filterPart = state.filter ? ` ${st.yellow(`[filter: ${state.filter}]`)}` : '';
  const hintText =
    maxCols !== undefined && maxCols < 92
      ? '(↑/↓, Enter, filter, Esc)'
      : '(↑/↓ move, Enter select, type to filter, Esc cancel)';
  const hintPart = st.dim(hintText);
  const lines: string[] = [`${st.cyan('◆')} ${st.bold(title)} ${hintPart}${filterPart}`];

  if (state.filtered.length === 0) {
    lines.push(st.dim('  (no matches — Backspace/Esc to clear filter)'));
    return maxCols !== undefined ? lines.map((l) => truncateAnsi(l, Math.max(10, maxCols))) : lines;
  }

  const end = Math.min(state.filtered.length, state.scrollOffset + state.maxVisible);
  if (state.scrollOffset > 0) {
    lines.push(st.dim(`  ↑ ${state.scrollOffset} more`));
  }

  for (let i = state.scrollOffset; i < end; i++) {
    const opt = state.filtered[i];
    if (!opt) continue;
    const active = i === state.cursor;
    const pointer = active ? st.cyan(st.bold('❯')) : ' ';
    const label = active ? st.cyan(st.bold(opt.label)) : opt.label;
    const hint = opt.hint ? ` ${st.dim(opt.hint)}` : '';
    lines.push(`${pointer} ${label}${hint}`);
  }

  const remaining = state.filtered.length - end;
  if (remaining > 0) {
    lines.push(st.dim(`  ↓ ${remaining} more`));
  }
  return maxCols !== undefined ? lines.map((l) => truncateAnsi(l, Math.max(10, maxCols))) : lines;
}

export interface TuiSelectOptions {
  title: string;
  options: SelectOption[];
  defaultIndex?: number;
  maxVisible?: number;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
}

function clearRenderedLines(output: NodeJS.WriteStream, count: number): void {
  if (count <= 0) return;
  output.write(`\x1b[${count}A\r\x1b[J`);
}

/**
 * Interactive arrow-key select menu with scrolling and live type-to-filter.
 */
export async function tuiSelect(opts: TuiSelectOptions): Promise<string> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const st = createStyle(Boolean(output.isTTY));
  let state = createSelectState(opts.options, opts.defaultIndex ?? 0, opts.maxVisible ?? 10);

  readline.emitKeypressEvents(input);
  const prevRaw = input.isRaw;
  if (typeof input.setRawMode === 'function') {
    input.setRawMode(true);
  }
  input.resume();
  output.write('\x1b[?25l');

  let renderedCount = 0;
  const draw = (): void => {
    clearRenderedLines(output, renderedCount);
    const cols = Math.max(20, output.columns ?? 80);
    const lines = renderSelectLines(opts.title, state, Boolean(output.isTTY), cols - 1);
    output.write(`${lines.join('\n')}\n`);
    renderedCount = countVisualRows(lines, cols);
  };

  draw();

  return await new Promise<string>((resolve, reject) => {
    const cleanup = (): void => {
      input.removeListener('keypress', onKeypress);
      input.removeListener('end', onEnd);
      input.removeListener('close', onEnd);
      if (typeof input.setRawMode === 'function') {
        input.setRawMode(Boolean(prevRaw));
      }
      input.pause();
      output.write('\x1b[?25h');
    };

    const onEnd = (): void => {
      clearRenderedLines(output, renderedCount);
      cleanup();
      reject(new SetupCancelledError());
    };

    const onKeypress = (str: string | undefined, key: readline.Key): void => {
      if (key?.ctrl && key.name === 'c') {
        clearRenderedLines(output, renderedCount);
        output.write(`${st.red('✖')} Cancelled\n`);
        cleanup();
        reject(new SetupCancelledError());
        return;
      }

      let action: SelectAction | null = null;
      if (key?.name === 'up') {
        action = { type: 'move', delta: -1 };
      } else if (key?.name === 'down') {
        action = { type: 'move', delta: 1 };
      } else if (key?.name === 'pageup') {
        action = { type: 'move', delta: -state.maxVisible };
      } else if (key?.name === 'pagedown') {
        action = { type: 'move', delta: state.maxVisible };
      } else if (key?.name === 'return' || key?.name === 'enter') {
        action = { type: 'submit' };
      } else if (key?.name === 'escape') {
        action = { type: 'cancel' };
      } else if (key?.name === 'backspace') {
        action = { type: 'filter_backspace' };
      } else if (str && !key?.ctrl && !key?.meta && /^[^\x00-\x1f\x7f-\x9f]$/u.test(str)) {
        action = { type: 'filter_char', ch: str };
      }

      if (!action) return;
      const res = reduceSelectState(state, action);
      state = res.state;

      if (res.done === 'cancelled') {
        clearRenderedLines(output, renderedCount);
        output.write(`${st.red('✖')} Cancelled\n`);
        cleanup();
        reject(new SetupCancelledError());
        return;
      }

      if (res.done) {
        clearRenderedLines(output, renderedCount);
        output.write(`${st.green('✔')} ${st.bold(opts.title)} ${st.dim('›')} ${st.cyan(res.done.label)}\n`);
        cleanup();
        resolve(res.done.value);
        return;
      }

      draw();
    };

    input.on('keypress', onKeypress);
    input.on('end', onEnd);
    input.on('close', onEnd);
  });
}

export interface TuiConfirmOptions {
  title: string;
  defaultValue?: boolean;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
}

/**
 * Interactive single-line Yes/No toggle (`←`/`→`, `y`/`n`, `Enter`).
 */
export async function tuiConfirm(opts: TuiConfirmOptions): Promise<boolean> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const st = createStyle(Boolean(output.isTTY));
  let value = opts.defaultValue ?? true;

  readline.emitKeypressEvents(input);
  const prevRaw = input.isRaw;
  if (typeof input.setRawMode === 'function') {
    input.setRawMode(true);
  }
  input.resume();
  output.write('\x1b[?25l');

  const draw = (): void => {
    const yesPart = value ? st.cyan(st.bold('● Yes')) : st.dim('○ Yes');
    const noPart = !value ? st.cyan(st.bold('● No')) : st.dim('○ No');
    const maxCols = Math.max(20, (output.columns ?? 80) - 1);
    const controls = `  ${yesPart} ${st.dim('/')} ${noPart}  ${st.dim('(←/→, y/n, Enter)')}`;
    // Reserve room for the controls so a long title is cut instead of hiding them.
    const titleRoom = Math.max(4, maxCols - [...stripAnsi(controls)].length - 2);
    const line = truncateAnsi(`${st.cyan('◆')} ${st.bold(truncateAnsi(opts.title, titleRoom))}${controls}`, maxCols);
    output.write(`\r\x1b[2K${line}`);
  };

  draw();

  return await new Promise<boolean>((resolve, reject) => {
    const cleanup = (): void => {
      input.removeListener('keypress', onKeypress);
      input.removeListener('end', onEnd);
      input.removeListener('close', onEnd);
      if (typeof input.setRawMode === 'function') {
        input.setRawMode(Boolean(prevRaw));
      }
      input.pause();
      output.write('\x1b[?25h');
    };

    const onEnd = (): void => {
      output.write('\n');
      cleanup();
      reject(new SetupCancelledError());
    };

    const finish = (chosen: boolean): void => {
      output.write(
        `\r\x1b[2K${st.green('✔')} ${st.bold(opts.title)} ${st.dim('›')} ${st.cyan(chosen ? 'Yes' : 'No')}\n`,
      );
      cleanup();
      resolve(chosen);
    };

    const onKeypress = (_str: string | undefined, key: readline.Key): void => {
      if ((key?.ctrl && key.name === 'c') || key?.name === 'escape') {
        output.write(`\r\x1b[2K${st.red('✖')} Cancelled\n`);
        cleanup();
        reject(new SetupCancelledError());
        return;
      }
      if (key?.name === 'left' || key?.name === 'right' || key?.name === 'tab' || key?.name === 'space') {
        value = !value;
        draw();
        return;
      }
      if (key?.name === 'y' && !key.ctrl && !key.meta) {
        finish(true);
        return;
      }
      if (key?.name === 'n' && !key.ctrl && !key.meta) {
        finish(false);
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter') {
        finish(value);
      }
    };

    input.on('keypress', onKeypress);
    input.on('end', onEnd);
    input.on('close', onEnd);
  });
}

export interface TuiTextOptions {
  title: string;
  defaultValue?: string;
  placeholder?: string;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
}

/**
 * Styled text input prompt with optional default value.
 */
export async function tuiText(opts: TuiTextOptions): Promise<string> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const st = createStyle(Boolean(output.isTTY));
  const hint = opts.defaultValue
    ? st.dim(` [${opts.defaultValue}]`)
    : opts.placeholder
      ? st.dim(` (${opts.placeholder})`)
      : '';

  const rl = createInterface({ input, output });
  // Ctrl+C (SIGINT) or a closed stream aborts the question; report it as a normal cancellation.
  const ac = new AbortController();
  rl.on('SIGINT', () => ac.abort());
  rl.on('close', () => ac.abort());
  try {
    const raw = (await rl.question(`${st.cyan('◆')} ${st.bold(opts.title)}${hint}: `, { signal: ac.signal })).trim();
    const finalVal = raw || opts.defaultValue || '';
    if (output.isTTY) {
      output.write(
        `\x1b[1A\r\x1b[2K${st.green('✔')} ${st.bold(opts.title)} ${st.dim('›')} ${st.cyan(finalVal || '(empty)')}\n`,
      );
    }
    return finalVal;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw new SetupCancelledError();
    throw err;
  } finally {
    rl.close();
  }
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

/**
 * Render an animated Braille spinner with elapsed seconds on TTY while an async operation runs.
 */
export async function withSpinner<T>(
  label: string,
  fn: () => Promise<T>,
  opts: { input?: NodeJS.ReadStream; output?: NodeJS.WriteStream } = {},
): Promise<T> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const st = createStyle(Boolean(output.isTTY));

  if (!isInteractiveTty(input, output)) {
    output.write(`${label}...\n`);
    return await fn();
  }

  let idx = 0;
  const start = Date.now();
  const render = (): void => {
    const frame = SPINNER_FRAMES[idx % SPINNER_FRAMES.length] ?? '⠋';
    const sec = Math.floor((Date.now() - start) / 1000);
    const elapsed = sec > 0 ? st.dim(` (${sec}s)`) : '';
    const maxCols = Math.max(20, (output.columns ?? 80) - 1);
    output.write(`\r\x1b[2K${truncateAnsi(`${st.cyan(frame)} ${label}${elapsed}`, maxCols)}`);
    idx += 1;
  };

  render();
  const timer = setInterval(render, 100);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    output.write('\r\x1b[2K');
  }
}
