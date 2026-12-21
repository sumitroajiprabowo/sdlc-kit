import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  countVisualRows,
  createSelectState,
  createStyle,
  displayWidth,
  isInteractiveTty,
  reduceSelectState,
  renderSelectLines,
  type SelectOption,
  SetupCancelledError,
  stripAnsi,
  truncateAnsi,
  tuiConfirm,
  tuiSelect,
  tuiText,
  withSpinner,
} from '../lib/tui.js';

function makeOptions(count: number): SelectOption[] {
  return Array.from({ length: count }, (_, i) => ({
    label: `item-${String(i + 1).padStart(2, '0')}`,
    value: `val-${i + 1}`,
    hint: i === 0 ? 'recommended' : undefined,
  }));
}

test('createSelectState and reduceSelectState handle wrap-around movement and scrolling', () => {
  const opts = makeOptions(25);
  let state = createSelectState(opts, 0, 10);
  assert.equal(state.cursor, 0);
  assert.equal(state.scrollOffset, 0);

  // Move up from 0 wraps to last item and scrolls viewport to bottom
  let res = reduceSelectState(state, { type: 'move', delta: -1 });
  state = res.state;
  assert.equal(state.cursor, 24);
  assert.equal(state.scrollOffset, 15);

  // Move down from last wraps back to 0 and scrolls viewport to top
  res = reduceSelectState(state, { type: 'move', delta: 1 });
  state = res.state;
  assert.equal(state.cursor, 0);
  assert.equal(state.scrollOffset, 0);

  // Move down past maxVisible shifts scrollOffset
  res = reduceSelectState(state, { type: 'move', delta: 12 });
  state = res.state;
  assert.equal(state.cursor, 12);
  assert.equal(state.scrollOffset, 3);
});

test('reduceSelectState handles live filtering, backspace, submit, and cancel', () => {
  const opts: SelectOption[] = [
    { label: 'billgate-svc', value: 'billgate-svc', hint: 'go' },
    { label: 'ops-fe', value: 'ops-fe', hint: 'node' },
    { label: 'go-gateway', value: 'go-gateway', hint: 'go' },
  ];
  let state = createSelectState(opts, 0, 10);

  for (const ch of ['g', 'a', 't']) {
    state = reduceSelectState(state, { type: 'filter_char', ch }).state;
  }
  assert.equal(state.filter, 'gat');
  assert.deepEqual(
    state.filtered.map((o) => o.value),
    ['billgate-svc', 'go-gateway'],
  );

  state = reduceSelectState(state, { type: 'move', delta: 1 }).state;
  const sub = reduceSelectState(state, { type: 'submit' });
  assert.deepEqual(sub.done, { value: 'go-gateway', label: 'go-gateway' });

  // Cancel clears active filter first; second cancel returns 'cancelled'
  const firstCancel = reduceSelectState(state, { type: 'cancel' });
  assert.equal(firstCancel.done, undefined);
  assert.equal(firstCancel.state.filter, '');
  assert.equal(firstCancel.state.filtered.length, 3);

  const secondCancel = reduceSelectState(firstCancel.state, { type: 'cancel' });
  assert.equal(secondCancel.done, 'cancelled');

  // Backspace trims filter
  let f = reduceSelectState(state, { type: 'filter_backspace' }).state;
  assert.equal(f.filter, 'ga');
  f = reduceSelectState(f, { type: 'filter_clear' }).state;
  assert.equal(f.filter, '');
});

test('renderSelectLines formats active row, scroll indicators, and empty filter cleanly without ANSI', () => {
  const opts = makeOptions(15);
  let state = createSelectState(opts, 5, 5);
  const lines = renderSelectLines('Pick item', state, false);
  assert.ok(lines[0]?.includes('◆ Pick item'));
  assert.ok(lines.some((l) => l.includes('↑') && l.includes('more')));
  assert.ok(lines.some((l) => l.includes('↓') && l.includes('more')));
  assert.ok(lines.some((l) => l.startsWith('❯ item-06')));
  for (const line of lines) {
    assert.equal(/\x1b\[/.test(line), false, 'color=false must emit no ANSI codes');
  }

  state = reduceSelectState(state, { type: 'filter_char', ch: 'zzz-nomatch' }).state;
  const emptyLines = renderSelectLines('Pick item', state, false);
  assert.ok(emptyLines.some((l) => l.includes('no matches')));
  assert.equal(reduceSelectState(state, { type: 'submit' }).done, undefined);
});

test('createStyle, isInteractiveTty, and SetupCancelledError behave safely', () => {
  const plain = createStyle(false);
  assert.equal(plain.cyan('hi'), 'hi');
  assert.equal(plain.bold('hi'), 'hi');

  const prevNoColor = process.env.NO_COLOR;
  try {
    delete process.env.NO_COLOR;
    const colored = createStyle(true);
    assert.ok(colored.cyan('hi').includes('\x1b[36m'));
    process.env.NO_COLOR = '1';
    assert.equal(createStyle(true).cyan('hi'), 'hi');
  } finally {
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
  }

  assert.equal(isInteractiveTty({ isTTY: false }, { isTTY: true }), false);
  assert.equal(isInteractiveTty({ isTTY: true }, { isTTY: false }), false);
  assert.equal(isInteractiveTty({ isTTY: true }, { isTTY: true }), true);
  assert.equal(new SetupCancelledError().name, 'SetupCancelledError');
});

function createMockTtyStreams() {
  const input = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
  };
  const output = new PassThrough() as PassThrough & { isTTY?: boolean };
  const rawCalls: boolean[] = [];
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (mode: boolean) => {
    rawCalls.push(mode);
    input.isRaw = mode;
  };
  output.isTTY = true;

  let outText = '';
  output.on('data', (chunk) => {
    outText += chunk.toString('utf8');
  });

  return {
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    rawStream: input,
    rawCalls,
    getOutput: () => outText,
  };
}

test('tuiSelect handles arrow keys, Enter, rawMode cleanup, and Ctrl+C cancel on TTY', async () => {
  const tty1 = createMockTtyStreams();
  const promise = tuiSelect({
    title: 'Pick CLI',
    options: [
      { label: 'claude', value: 'claude', hint: 'Claude Code' },
      { label: 'copilot', value: 'copilot', hint: 'GitHub Copilot CLI' },
    ],
    input: tty1.input,
    output: tty1.output,
  });

  setImmediate(() => {
    tty1.rawStream.write('\x1b[B'); // Down arrow -> copilot
    tty1.rawStream.write('\r'); // Enter
  });

  const chosen = await promise;
  assert.equal(chosen, 'copilot');
  assert.deepEqual(tty1.rawCalls, [true, false]);
  assert.ok(tty1.getOutput().includes('\x1b[?25l'));
  assert.ok(tty1.getOutput().includes('\x1b[?25h'));
  assert.ok(tty1.getOutput().includes('✔'));

  const tty2 = createMockTtyStreams();
  const cancelPromise = tuiSelect({
    title: 'Pick CLI',
    options: [{ label: 'claude', value: 'claude' }],
    input: tty2.input,
    output: tty2.output,
  });

  setImmediate(() => {
    tty2.rawStream.write('\x03'); // Ctrl+C
  });

  await assert.rejects(cancelPromise, SetupCancelledError);
  assert.deepEqual(tty2.rawCalls, [true, false]);
  assert.ok(tty2.getOutput().includes('\x1b[?25h'));
});

test('tuiConfirm toggles with right arrow and restores rawMode & cursor', async () => {
  const tty = createMockTtyStreams();
  const promise = tuiConfirm({
    title: 'Enable mobile?',
    defaultValue: true,
    input: tty.input,
    output: tty.output,
  });

  setImmediate(() => {
    tty.rawStream.write('\x1b[C'); // Right arrow -> toggle to No
    tty.rawStream.write('\r'); // Enter
  });

  const result = await promise;
  assert.equal(result, false);
  assert.deepEqual(tty.rawCalls, [true, false]);
  assert.ok(tty.getOutput().includes('\x1b[?25h'));
  assert.ok(tty.getOutput().includes('No'));
});

test('tuiConfirm ignores Ctrl+Y so a default-No prompt is not accepted', async () => {
  const tty = createMockTtyStreams();
  const promise = tuiConfirm({ title: 'Delete?', defaultValue: false, input: tty.input, output: tty.output });
  setImmediate(() => {
    tty.rawStream.write('\x19'); // Ctrl+Y
    tty.rawStream.write('\r'); // Enter keeps default No
  });
  assert.equal(await promise, false);
});

test('narrow 80-column TTY clamps long headers and prevents line-wrap ghost duplication', async () => {
  const opts: SelectOption[] = [
    { label: 'high', value: 'high', hint: 'recommended default for reasoning' },
    { label: 'medium', value: 'medium' },
    { label: 'low', value: 'low' },
  ];
  const state = createSelectState(opts, 0, 10);
  const lines = renderSelectLines('Effort for claude-opus-5-5', state, true, 79);
  for (const line of lines) {
    assert.ok(stripAnsi(line).length <= 79, `line exceeded 79 visible cols: ${stripAnsi(line)}`);
  }
  assert.equal(countVisualRows(lines, 80), lines.length);

  const plainTrunc = truncateAnsi('hello world very long string', 10);
  assert.equal(plainTrunc, 'hello wor…');
  assert.equal(/\x1b/.test(plainTrunc), false);

  const coloredTrunc = truncateAnsi('\x1b[36mhello world very long string\x1b[39m', 10);
  assert.equal(stripAnsi(coloredTrunc), 'hello wor…');
  assert.ok(coloredTrunc.includes('\x1b[0m'));
  assert.equal(countVisualRows(['x'.repeat(82)], 80), 2);

  const tty = createMockTtyStreams();
  (tty.output as NodeJS.WriteStream & { columns?: number }).columns = 80;
  const p = tuiSelect({
    title: 'Effort for claude-opus-5-5',
    options: opts,
    input: tty.input,
    output: tty.output,
  });
  setImmediate(() => {
    tty.rawStream.write('\x1b[B');
    tty.rawStream.write('\x1b[A');
    tty.rawStream.write('\r');
  });
  assert.equal(await p, 'high');
});

test('withSpinner without a TTY prints the label once and passes through result and errors', async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  let written = '';
  output.on('data', (chunk) => {
    written += String(chunk);
  });

  assert.equal(await withSpinner('Working', async () => 42, { input, output }), 42);
  assert.equal(written, 'Working...\n');
  await assert.rejects(
    withSpinner('Failing', async () => Promise.reject(new Error('boom')), { input, output }),
    /boom/,
  );
});

test('truncateAnsi never splits a surrogate pair', () => {
  const out = truncateAnsi('😀😀😀😀', 3);
  assert.equal(out, '😀…');
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(out));
});

test('tuiConfirm restores raw mode and rejects when the input stream ends', async () => {
  const tty = createMockTtyStreams();
  const promise = tuiConfirm({ title: 'Go?', input: tty.input, output: tty.output });
  setImmediate(() => tty.rawStream.end());
  await assert.rejects(promise, SetupCancelledError);
  assert.equal(tty.rawCalls[tty.rawCalls.length - 1], false);
  assert.equal(tty.rawStream.listenerCount('keypress'), 0);
});

test('tuiConfirm keeps the Yes/No controls visible for a very long title', async () => {
  const tty = createMockTtyStreams();
  const promise = tuiConfirm({ title: 'x'.repeat(300), input: tty.input, output: tty.output });
  setImmediate(() => tty.rawStream.write('\r'));
  await promise;
  assert.match(tty.getOutput(), /Yes.*No/);
});

test('wide characters count as two cells for truncation and row counting', () => {
  assert.equal(countVisualRows(['你好'], 2), 2);
  assert.equal(countVisualRows(['你好'], 4), 1);
  const cut = truncateAnsi('你好世界', 5);
  assert.ok(displayWidth(cut) <= 5, cut);
});

test('tuiText turns Ctrl+C into SetupCancelledError', async () => {
  const tty = createMockTtyStreams();
  const promise = tuiText({ title: 'Name', input: tty.input, output: tty.output });
  setImmediate(() => tty.rawStream.write('\x03'));
  await assert.rejects(promise, SetupCancelledError);
});
