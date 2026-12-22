import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import {
  collectBannerInfo,
  executeShellCommand,
  filterAppCommands,
  getAppSlashCommands,
  readInteractiveLine,
  renderAppBanner,
  runAppShell,
  tokenizeArgs,
} from '../lib/app-shell.js';
import { DEFAULT_PACKAGE_ROOT, parseArgs } from '../lib/installer.js';
import { _runStateTestSeam, initRun } from '../lib/run-engine.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getAppSlashCommands and filterAppCommands provide English slash command autocomplete', () => {
  const cmds = getAppSlashCommands(DEFAULT_PACKAGE_ROOT);
  const cliCmds = cmds.filter((c) => c.kind === 'cli');
  const wfCmds = cmds.filter((c) => c.kind === 'workflow');
  assert.equal(cliCmds.length, 24);
  assert.equal(wfCmds.length, 13);
  assert.ok(cmds.every((c) => c.description.trim().length > 10));

  assert.equal(filterAppCommands(cmds, '/').length, cmds.length);
  const refMatches = filterAppCommands(cmds, '/ref');
  assert.equal(refMatches[0]?.command, '/refresh');
  assert.ok(refMatches.some((c) => c.command === '/sdlc-refresh'));
  assert.equal(filterAppCommands(cmds, '/doc')[0]?.command, '/doctor');
  assert.deepEqual(filterAppCommands(cmds, 'hello'), []);
  assert.deepEqual(filterAppCommands(cmds, '/team -p'), []);
});

test('renderAppBanner formats workspace, team.json, and active runs cleanly', () => {
  const home = makeTempDir('sdlc-app-home-');
  const proj = makeTempDir('sdlc-app-proj-');
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -v' } }));

  const unconfigured = collectBannerInfo(proj, home, DEFAULT_PACKAGE_ROOT);
  const renderedEmpty = renderAppBanner(unconfigured, false);
  assert.ok(renderedEmpty.includes('Multi-CLI SDLC Cockpit'));
  assert.ok(renderedEmpty.includes('not configured — run /team'));

  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({ version: 1, roles: { backend: { cli: 'claude', model: 'sonnet', enabled: true, paths: [] } } }),
  );
  fs.mkdirSync(path.join(proj, '.claude', 'tasks', 'feat-login'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.claude', 'tasks', 'feat-login', 'run.json'), '{}');

  const configured = collectBannerInfo(proj, home, DEFAULT_PACKAGE_ROOT);
  const renderedFull = renderAppBanner(configured, false);
  assert.ok(renderedFull.includes('1 active roles'));
  assert.ok(renderedFull.includes('feat-login'));
});

function createMockTty() {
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
  output.on('data', (c) => {
    outText += c.toString('utf8');
  });

  return {
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    raw: input,
    rawCalls,
    getOutput: () => outText,
  };
}

test('readInteractiveLine shows live / dropdown, supports Tab completion, and restores rawMode', async () => {
  const cmds = getAppSlashCommands(DEFAULT_PACKAGE_ROOT);

  // 1) Type /ref + Enter -> selects highlighted /refresh
  const tty1 = createMockTty();
  const p1 = readInteractiveLine({
    prompt: 'sdlc-kit › ',
    commands: cmds,
    history: [],
    input: tty1.input,
    output: tty1.output,
  });
  setImmediate(() => {
    tty1.raw.write('/ref');
    tty1.raw.write('\r');
  });
  const res1 = await p1;
  assert.equal(res1, '/refresh');
  assert.deepEqual(tty1.rawCalls, [true, false]);
  assert.ok(tty1.getOutput().includes('Refresh detected AI CLIs'));

  // 2) Type /doc + Tab + Enter -> autocompletes /doctor
  const tty2 = createMockTty();
  const p2 = readInteractiveLine({
    prompt: 'sdlc-kit › ',
    commands: cmds,
    history: [],
    input: tty2.input,
    output: tty2.output,
  });
  setImmediate(() => {
    tty2.raw.write('/doc\t\r');
  });
  const res2 = await p2;
  assert.equal(res2, '/doctor');
  assert.deepEqual(tty2.rawCalls, [true, false]);

  // 3) Ctrl+C on empty buffer returns null
  const tty3 = createMockTty();
  const p3 = readInteractiveLine({
    prompt: 'sdlc-kit › ',
    commands: cmds,
    history: [],
    input: tty3.input,
    output: tty3.output,
  });
  setImmediate(() => {
    tty3.raw.write('\x03');
  });
  const res3 = await p3;
  assert.equal(res3, null);
  assert.deepEqual(tty3.rawCalls, [true, false]);
});

test('executeShellCommand and runAppShell run cockpit commands end-to-end', async () => {
  const home = makeTempDir('sdlc-repl-home-');
  const proj = makeTempDir('sdlc-repl-proj-');
  fs.writeFileSync(
    path.join(proj, 'package.json'),
    JSON.stringify({ name: 'repl-proj', scripts: { test: 'node -v' } }),
  );

  const out: string[] = [];
  const script = [
    '/help',
    '/inspect',
    '/audit',
    '/doctor',
    '/start demo-run feature',
    '/issues',
    '/status',
    '/check demo-run',
    '/sdlc-spec',
    '/nope',
    'hello',
    '/exit',
  ];
  let idx = 0;

  await runAppShell({
    cwd: proj,
    homeDir: home,
    packageRoot: DEFAULT_PACKAGE_ROOT,
    write: (line) => out.push(line),
    readLine: async () => script[idx++] ?? null,
  });

  const joined = out.join('\n');
  assert.ok(joined.includes('Multi-CLI SDLC Cockpit'));
  assert.ok(joined.includes('Slash Commands Reference'));
  assert.ok(joined.includes('Mode: single-repo'));
  assert.ok(joined.includes('SDLC Project Audit'));
  assert.ok(joined.includes('Workspace Issues'));
  assert.ok(joined.includes('sdlc-kit --doctor'));
  assert.ok(joined.includes('Initialized feature run'));
  assert.ok(joined.includes('demo-run'));
  assert.ok(joined.includes('0 error(s)'));
  assert.ok(joined.includes('/sdlc-spec —'));
  assert.ok(joined.includes('Unknown command "/nope"'));
  assert.ok(joined.includes('Tip: Type / to open slash commands'));
  assert.ok(joined.includes('Goodbye!'));

  // Direct executeShellCommand coverage for /exit
  const exitAction = await executeShellCommand('/exit', {
    cwd: proj,
    homeDir: home,
    packageRoot: DEFAULT_PACKAGE_ROOT,
    write: () => {},
    bannerInfo: () => collectBannerInfo(proj, home, DEFAULT_PACKAGE_ROOT),
  });
  assert.equal(exitAction, 'exit');
});

test('parseArgs supports app/install aliases and non-TTY piped app shell', () => {
  assert.equal(parseArgs(['app']).app, true);
  assert.equal(parseArgs(['shell']).app, true);
  assert.equal(parseArgs(['--app']).app, true);
  assert.equal(parseArgs(['install', '--dry-run']).install, true);
  assert.equal(parseArgs(['--install', '--dry-run']).install, true);

  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist', 'bin', 'cli.js');
  const proj = makeTempDir('sdlc-app-cli-');
  const out = execFileSync(process.execPath, [cliPath, 'app'], {
    cwd: proj,
    input: '/help\n/exit\n',
    encoding: 'utf8',
    env: { ...process.env, HOME: proj, USERPROFILE: proj },
  });
  assert.ok(out.includes('Multi-CLI SDLC Cockpit'));
  assert.ok(out.includes('Slash Commands Reference'));
  assert.ok(out.includes('Goodbye!'));
});

test('renderAppBanner clamps cleanly for narrow terminals and shell supports /team show, /prepare, /approve, /rerun', async () => {
  const home = makeTempDir('sdlc-app-v2-home-');
  const proj = makeTempDir('sdlc-app-v2-proj-');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({
      version: 1,
      roles: {
        'tech-lead': { cli: 'claude', model: 'opus', enabled: true, paths: [] },
        backend: { cli: 'copilot', model: 'gpt-5.4', effort: 'medium', enabled: true, paths: ['src/'] },
      },
    }),
  );

  const info = collectBannerInfo(proj, home, DEFAULT_PACKAGE_ROOT);
  const narrow = renderAppBanner(info, false, 60);
  for (const line of narrow.split('\n')) {
    assert.ok(line.length <= 62, `Banner line exceeded narrow width: ${line.length}`);
  }

  const out: string[] = [];
  const script = [
    '/team show',
    '/start feat-x',
    '/prepare feat-x clarify',
    '/dag feat-x',
    '/board feat-x',
    '/logs feat-x',
    '/stats',
    '/approve feat-x gate-design',
    '/rerun feat-x design-review fix schema',
    '/exit',
  ];
  let idx = 0;
  await runAppShell({
    cwd: proj,
    homeDir: home,
    packageRoot: DEFAULT_PACKAGE_ROOT,
    write: (line) => out.push(line),
    readLine: async () => script[idx++] ?? null,
  });

  const joined = out.join('\n');
  assert.ok(joined.includes('Active roster:'));
  assert.ok(joined.includes('copilot'));
  assert.ok(joined.includes('Prepared clarify ->'));
  assert.ok(joined.includes('DAG: feat-x'));
  assert.ok(joined.includes('# Task Board'));
  assert.ok(joined.includes('SDLC Stats: 1 run(s)'));
  assert.ok(joined.includes('NOT approved'));
  assert.ok(joined.includes('Reset steps:'));
  assert.ok(fs.existsSync(path.join(home, '.sdlc-kit', 'history')));
});

test('readInteractiveLine walks history with Up even when a recalled entry opens the dropdown', async () => {
  const cmds = getAppSlashCommands(DEFAULT_PACKAGE_ROOT);
  const tty = createMockTty();
  const p = readInteractiveLine({
    prompt: 'sdlc-kit › ',
    commands: cmds,
    history: ['/status', '/doctor'],
    input: tty.input,
    output: tty.output,
  });
  setImmediate(() => {
    tty.raw.write('\x1b[A');
    tty.raw.write('\x1b[A');
    tty.raw.write('\r');
  });
  assert.equal(await p, '/status');
});

test('readInteractiveLine resolves null and restores raw mode when input ends', async () => {
  const cmds = getAppSlashCommands(DEFAULT_PACKAGE_ROOT);
  const tty = createMockTty();
  const p = readInteractiveLine({ prompt: '> ', commands: cmds, history: [], input: tty.input, output: tty.output });
  setImmediate(() => tty.raw.end());
  assert.equal(await p, null);
  assert.deepEqual(tty.rawCalls, [true, false]);
});

test('tokenizeArgs keeps quoted phrases together', () => {
  assert.deepEqual(tokenizeArgs('/issues --search "foo bar" baz'), ['/issues', '--search', 'foo bar', 'baz']);
  assert.deepEqual(tokenizeArgs("/x 'a b'  c"), ['/x', 'a b', 'c']);
});

test('runAppShell exits non-zero for a failing piped session and records only slash history', async () => {
  const home = makeTempDir('sdlc-pipe-home-');
  const proj = makeTempDir('sdlc-pipe-proj-');
  fs.mkdirSync(path.join(home, '.sdlc-kit'), { recursive: true });
  fs.writeFileSync(path.join(home, '.sdlc-kit', 'history'), '/old\n');
  const script = ['hello world', '/check absent', '/exit'];
  let idx = 0;
  const out: string[] = [];
  const code = await runAppShell({
    cwd: proj,
    homeDir: home,
    packageRoot: DEFAULT_PACKAGE_ROOT,
    write: (line) => out.push(line),
    readLine: async () => script[idx++] ?? null,
  });
  assert.equal(code, 1);
  const hist = fs.readFileSync(path.join(home, '.sdlc-kit', 'history'), 'utf8').split('\n');
  assert.ok(hist.includes('/old'));
  assert.ok(hist.includes('/check absent'));
  assert.ok(!hist.includes('hello world'));
});

test('runAppShell history keeps /ask without its free-text argument', async () => {
  const home = makeTempDir('sdlc-ask-home-');
  const proj = makeTempDir('sdlc-ask-proj-');
  const script = ['/ask my password is hunter2', '/exit'];
  let idx = 0;
  await runAppShell({
    cwd: proj,
    homeDir: home,
    packageRoot: DEFAULT_PACKAGE_ROOT,
    write: () => {},
    readLine: async () => script[idx++] ?? null,
  });
  const text = fs.readFileSync(path.join(home, '.sdlc-kit', 'history'), 'utf8');
  assert.ok(text.split('\n').includes('/ask'));
  assert.ok(!text.includes('hunter2'));
});

test('readInteractiveLine Backspace removes a whole emoji, not half of it', async () => {
  const cmds = getAppSlashCommands(DEFAULT_PACKAGE_ROOT);
  const tty = createMockTty();
  const p = readInteractiveLine({ prompt: '> ', commands: cmds, history: [], input: tty.input, output: tty.output });
  setImmediate(() => {
    tty.raw.write('a😀');
    tty.raw.write('\x7f');
    tty.raw.write('\r');
  });
  assert.equal(await p, 'a');
});

test('executeShellCommand /run aborts instead of committing into a force-reinitialized replacement run', async () => {
  const home = makeTempDir('sdlc-shell-run-home-');
  const proj = makeTempDir('sdlc-shell-run-proj-');
  fs.mkdirSync(path.join(proj, '.sdlc', 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({ roles: { 'tech-lead': { cli: 'claude', model: 'opus', enabled: true } } }),
  );
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'workflows', 't.json'),
    JSON.stringify({
      name: 't',
      steps: [
        { id: 'a', type: 'script', run: 'true' },
        { id: 'g', type: 'gate', needs: ['a'] },
      ],
    }),
  );
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  initRun(taskDir, 't', { cwd: proj, homeDir: home });
  const oldRunId = _runStateTestSeam.readRunState(taskDir).runId;

  const lines: string[] = [];
  let replaced = false;
  const mockOutput = {
    isTTY: false,
    write: () => {
      if (!replaced) {
        replaced = true;
        initRun(taskDir, 't', { cwd: proj, homeDir: home, force: true });
      }
      return true;
    },
  } as unknown as NodeJS.WriteStream;

  await executeShellCommand('/run t', {
    cwd: proj,
    homeDir: home,
    packageRoot: DEFAULT_PACKAGE_ROOT,
    bannerInfo: () => collectBannerInfo(proj, home, DEFAULT_PACKAGE_ROOT),
    write: (line) => lines.push(line),
    output: mockOutput,
  });

  assert.equal(replaced, true);
  assert.notEqual(_runStateTestSeam.readRunState(taskDir).runId, oldRunId);
  assert.ok(lines.some((l) => /re-initialized/i.test(l)));
  // The replacement run's step "a" must remain untouched (pending, attempts 0).
  const replacementStep = _runStateTestSeam.readRunState(taskDir).steps.a;
  assert.equal(replacementStep?.status, 'pending');
  assert.equal(replacementStep?.attempts, 0);
});
