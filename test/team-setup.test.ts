import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_PACKAGE_ROOT, parseArgs } from '../lib/installer.js';
import {
  buildAutoPresetRoster,
  buildProbeCommand,
  type CliId,
  type DetectedCli,
  type DiscoveredModels,
  detectSystemClis,
  formatSlashCommandReference,
  getSlashCommands,
  groupAgyModels,
  type ProbeResult,
  parseAgyModels,
  parseAiderModels,
  parseClaudeHelpEfforts,
  parseCopilotHelpEfforts,
  parseCopilotModels,
  parseOpencodeModels,
  readClaudeDefaultModel,
  readClaudeLocalModels,
  readCodexDefaultModel,
  readCodexModelsCache,
  readGeminiDefaultModel,
  readGooseDefaultModel,
  runTeamSetup,
} from '../lib/team-setup.js';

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

function createMockBin(dir: string, name: string, scriptBody = '#!/bin/sh\necho ok\n'): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, scriptBody, { mode: 0o755 });
  return file;
}

test('detectSystemClis finds available binaries on PATH and marks missing ones', () => {
  const binDir = makeTempDir('sdlc-kit-bin-');
  createMockBin(binDir, 'claude');
  createMockBin(binDir, 'agy');
  createMockBin(binDir, 'copilot');
  createMockBin(binDir, 'gemini');
  createMockBin(binDir, 'aider');
  createMockBin(binDir, 'goose');
  createMockBin(binDir, 'cline');
  createMockBin(binDir, 'roo');
  createMockBin(binDir, 'plandex');
  createMockBin(binDir, 'amp');

  const detected = detectSystemClis({ envPath: binDir, platform: 'darwin' });
  assert.equal(detected.length, 12);
  const byId = new Map(detected.map((d) => [d.id, d]));

  assert.equal(byId.get('claude')?.available, true);
  assert.equal(byId.get('agy')?.available, true);
  assert.equal(byId.get('copilot')?.available, true);
  for (const agent of ['gemini', 'aider', 'goose', 'cline', 'roo', 'plandex', 'amp'] as const) {
    assert.equal(byId.get(agent)?.available, true, `${agent} should be detected`);
  }
  assert.equal(byId.get('codex')?.available, false);
  assert.equal(byId.get('opencode')?.available, false);
  assert.equal(byId.get('copilot')?.binaryPath, path.join(binDir, 'copilot'));
});

test('model and effort parsers extract deduplicated models & effort choices across CLIs', () => {
  const agyOut = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'gemini-pro-orchestrator\tOrchestrator',
    'gemini-4-neon-high\tDuplicate',
  ].join('\n');
  const rawAgy = parseAgyModels(agyOut);
  assert.equal(rawAgy.length, 8);
  const grouped = groupAgyModels(rawAgy);
  assert.deepEqual(grouped, [
    { id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', effortMode: 'suffix' },
    { id: 'claude-opus-5-5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', effortMode: 'suffix' },
    { id: 'gemini-pro-orchestrator', efforts: [], effortMode: 'none' },
  ]);

  const copilotHelp = [
    '  `logLevel`: log level for CLI',
    '',
    '  `model`: AI model to use for Copilot CLI.',
    '    - "claude-sonnet-4.6"',
    '    - "gpt-5.4"',
    '    - "gpt-4.1"',
    '',
    '  `statusLine`: custom status line',
  ].join('\n');
  assert.deepEqual(parseCopilotModels(copilotHelp), ['claude-sonnet-4.6', 'gpt-5.4', 'gpt-4.1']);

  assert.deepEqual(
    parseCopilotHelpEfforts(
      '  --effort, --reasoning-effort <level>  Set the reasoning effort level (choices: "low", "medium", "high", "xhigh")',
    ),
    ['low', 'medium', 'high', 'xhigh'],
  );
  assert.deepEqual(
    parseClaudeHelpEfforts('  --effort <level>  Effort level for the current session (low, medium, high, xhigh, max)'),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );

  const opencodeOut = [
    'opencode/deepseek-v4.1-flash-free',
    'opencode/big-pickle',
    'not-a-model-header',
    'opencode/big-pickle',
  ].join('\n');
  assert.deepEqual(parseOpencodeModels(opencodeOut), ['opencode/deepseek-v4.1-flash-free', 'opencode/big-pickle']);
});

test('readClaudeLocalModels & readCodexModelsCache read local caches with exact per-model efforts', () => {
  const home = makeTempDir('sdlc-kit-caches-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opusplan' }));
  assert.equal(readClaudeDefaultModel(home), null);

  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({
      additionalModelOptionsCache: [{ value: 'claude-fable-5-2[1m]', label: 'Fable' }],
      additionalModelCostsCache: {
        'claude-fable-5-2': {},
        'claude-opus-5-5': {},
        'claude-haiku-5-5': {},
      },
    }),
  );
  const claudeModels = readClaudeLocalModels(home, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(claudeModels.source, 'cache');
  const byClaudeId = new Map(claudeModels.modelOptions.map((o) => [o.id, o]));
  assert.deepEqual(byClaudeId.get('claude-fable-5-2')?.efforts, ['max']);
  assert.equal(byClaudeId.get('claude-fable-5-2')?.label, 'Fable');
  assert.deepEqual(byClaudeId.get('claude-opus-5-5')?.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(byClaudeId.get('claude-haiku-5-5')?.efforts, []);
  assert.equal(byClaudeId.get('claude-haiku-5-5')?.effortMode, 'none');

  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.4"\n[tui]\nscreen_reader = true\n');
  assert.equal(readCodexDefaultModel(home), 'gpt-5.4');

  fs.writeFileSync(
    path.join(home, '.codex', 'models_cache.json'),
    JSON.stringify({
      models: [
        {
          slug: 'gpt-5.4',
          visibility: 'list',
          default_reasoning_level: 'low',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }],
        },
        {
          slug: 'gpt-hidden',
          visibility: 'hide',
          default_reasoning_level: 'medium',
          supported_reasoning_levels: [{ effort: 'medium' }],
        },
      ],
    }),
  );
  const codexModels = readCodexModelsCache(home);
  assert.equal(codexModels.source, 'cache');
  assert.deepEqual(codexModels.models, ['gpt-5.4']);
  assert.deepEqual(codexModels.modelOptions[0]?.efforts, ['low', 'high', 'ultra']);
  assert.equal(codexModels.modelOptions[0]?.defaultEffort, 'low');
});

test('buildProbeCommand builds read-only probe commands across all 12 CLIs without bypass flags', () => {
  const forbidden = /dangerously|--yolo|--allow-all|bypassPermissions/;
  const clis: CliId[] = [
    'claude',
    'codex',
    'agy',
    'copilot',
    'opencode',
    'gemini',
    'aider',
    'goose',
    'cline',
    'roo',
    'plandex',
    'amp',
  ];
  for (const cli of clis) {
    const cmd = buildProbeCommand(cli, 'test-model', 'high');
    const joined = `${cmd.command} ${cmd.args.join(' ')}`;
    assert.equal(forbidden.test(joined), false, `${cli} probe must not use bypass flags`);
    assert.ok(joined.includes('PONG'));
    if (cli === 'claude' || cli === 'copilot') assert.ok(joined.includes('--effort high'));
    if (cli === 'codex') assert.ok(joined.includes('model_reasoning_effort="high"'));
    if (cli === 'agy') assert.equal(joined.includes('--effort'), false);
  }
});

test('parseAiderModels, readGeminiDefaultModel, and readGooseDefaultModel parse agent configs', () => {
  assert.deepEqual(parseAiderModels('Models which match:\n- claude-sonnet-4-6\n- gpt-5.4\n- claude-sonnet-4-6\n'), [
    'claude-sonnet-4-6',
    'gpt-5.4',
  ]);
  const home = makeTempDir('sdlc-kit-agents-home-');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'settings.json'), JSON.stringify({ model: { name: 'gemini-2.5-pro' } }));
  assert.equal(readGeminiDefaultModel(home), 'gemini-2.5-pro');

  fs.mkdirSync(path.join(home, '.config', 'goose'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.config', 'goose', 'config.yaml'),
    'GOOSE_PROVIDER: openai\nGOOSE_MODEL: gpt-5.4\n',
  );
  assert.equal(readGooseDefaultModel(home), 'gpt-5.4');
});

test('runTeamSetup configures 4-step role>CLI>model>effort across multi-repo with Fable max & agy suffix', async () => {
  const proj = makeTempDir('sdlc-kit-proj-');
  const home = makeTempDir('sdlc-kit-home-');

  const detected: DetectedCli[] = [
    { id: 'claude', label: 'Claude Code', binary: 'claude', available: true, binaryPath: '/usr/bin/claude' },
    { id: 'codex', label: 'Codex CLI', binary: 'codex', available: true, binaryPath: '/usr/bin/codex' },
    { id: 'agy', label: 'Antigravity', binary: 'agy', available: true, binaryPath: '/usr/bin/agy' },
    { id: 'copilot', label: 'GitHub Copilot CLI', binary: 'copilot', available: true, binaryPath: '/usr/bin/copilot' },
    { id: 'opencode', label: 'OpenCode', binary: 'opencode', available: false, binaryPath: null },
  ];

  const modelsByCli: Partial<Record<CliId, DiscoveredModels>> = {
    claude: {
      models: ['claude-fable-5-2', 'opus'],
      modelOptions: [
        { id: 'claude-fable-5-2', label: 'Fable', efforts: ['max'], defaultEffort: 'max', effortMode: 'flag' },
        { id: 'opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', effortMode: 'flag' },
      ],
      source: 'cache',
    },
    codex: {
      models: ['gpt-5.4', 'gpt-5.3-codex'],
      modelOptions: [
        {
          id: 'gpt-5.4',
          efforts: ['low', 'medium', 'high', 'xhigh', 'ultra'],
          defaultEffort: 'low',
          effortMode: 'flag',
        },
        {
          id: 'gpt-5.3-codex',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'medium',
          effortMode: 'flag',
        },
      ],
      source: 'cache',
    },
    agy: {
      models: ['gemini-4-neon', 'gemini-4-hydrogen'],
      modelOptions: [
        {
          id: 'gemini-4-neon',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'medium',
          effortMode: 'suffix',
        },
        { id: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', effortMode: 'suffix' },
      ],
      source: 'cli',
    },
    copilot: {
      models: ['claude-sonnet-4.6', 'gpt-4.1'],
      modelOptions: [
        {
          id: 'claude-sonnet-4.6',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
          effortMode: 'flag',
        },
        { id: 'gpt-4.1', efforts: [], effortMode: 'none' },
      ],
      source: 'cli',
    },
    opencode: {
      models: ['opencode/deepseek-v4.1-flash-free'],
      modelOptions: [{ id: 'opencode/deepseek-v4.1-flash-free', efforts: [], effortMode: 'none' }],
      source: 'cli',
    },
  };

  // Answers sequence (role > CLI > model > effort > [repo > paths]):
  // 1) tech-lead: y, claude(1), claude-fable-5-2(1) -> single effort 'max' auto-selected!
  // 2) backend: y, copilot(4), claude-sonnet-4.6(1), effort=high(3), repo api-svc(2), paths "internal/"
  // 3) frontend: y, codex(2), gpt-5.4(1), effort=ultra(5), repo web-app(3), paths "src/"
  // 4) mobile: n
  // 5) qa: y, agy(3), gemini-4-neon(1), effort=high(3) -> resolves gemini-4-neon-high, repo (1), paths "tests/"
  // 6) devops: n
  // 7) security: y, agy(3), gemini-4-neon(1), effort=xhigh(4) -> resolves gemini-4-neon-xhigh
  // 8) reviewer: y, copilot(4), claude-sonnet-4.6(1), effort=low(1) -> triggers separation violation with backend!
  // Separation fix for reviewer: y -> codex(2), gpt-5.3-codex(2), effort=xhigh(4)
  // Save scope: project(1)
  const answers = [
    'y',
    '1',
    '1',
    'y',
    '4',
    '1',
    '3',
    '2',
    'internal/',
    'y',
    '2',
    '1',
    '5',
    '3',
    'src/',
    'n',
    'y',
    '3',
    '1',
    '3',
    '1',
    'tests/',
    'n',
    'y',
    '3',
    '1',
    '4',
    'y',
    '4',
    '1',
    '1',
    'y',
    '2',
    '2',
    '4',
    '1',
  ];
  const lines: string[] = [];
  fs.mkdirSync(path.join(proj, 'api-svc'), { recursive: true });
  let cursor = 0;
  const probedCalls: Array<{ cli: CliId; model: string; effort?: string }> = [];

  const result = await runTeamSetup({
    cwd: proj,
    homeDir: home,
    detectClis: () => detected,
    discoverModels: (cli) => modelsByCli[cli] ?? { models: [], modelOptions: [], source: 'curated' },
    probeModel: (cli, model, effort): ProbeResult => {
      probedCalls.push({ cli, model, ...(effort ? { effort } : {}) });
      return {
        cli,
        model,
        ...(effort ? { effort } : {}),
        ok: true,
        resumeSupported: cli !== 'copilot',
        output: 'PONG',
      };
    },
    inspect: () => ({
      mode: 'multi-repo',
      stacks: ['go', 'node'],
      packageManager: null,
      commands: {},
      profiles: ['backend', 'frontend'],
      hasCi: true,
      hasE2e: false,
      docs: [],
      repos: [
        {
          name: 'api-svc',
          path: 'api-svc',
          stacks: ['go'],
          packageManager: null,
          commands: {},
          profiles: ['backend'],
          hasCi: true,
          hasE2e: false,
        },
        {
          name: 'web-app',
          path: 'web-app',
          stacks: ['node'],
          packageManager: 'npm',
          commands: {},
          profiles: ['frontend'],
          hasCi: true,
          hasE2e: false,
        },
      ],
    }),
    prompt: async () => answers[cursor++] ?? '',
    write: (line) => lines.push(line),
  });

  assert.equal(result.wrote, true);
  assert.equal(result.scope, 'project');
  assert.equal(result.violations.length, 0);
  assert.ok(lines.some((l) => l.includes('backend path "internal/" does not exist in api-svc')));
  assert.equal(
    lines.some((l) => l.includes('qa path')),
    false,
  );

  const saved = JSON.parse(fs.readFileSync(result.targetPath, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.roles['tech-lead'].cli, 'claude');
  assert.equal(saved.roles['tech-lead'].model, 'claude-fable-5-2');
  assert.equal(saved.roles['tech-lead'].effort, 'max');

  assert.equal(saved.roles.backend.cli, 'copilot');
  assert.equal(saved.roles.backend.model, 'claude-sonnet-4.6');
  assert.equal(saved.roles.backend.effort, 'high');
  assert.equal(saved.roles.backend.repo, 'api-svc');
  assert.equal(saved.roles.backend.resume, false);

  assert.equal(saved.roles.frontend.cli, 'codex');
  assert.equal(saved.roles.frontend.model, 'gpt-5.4');
  assert.equal(saved.roles.frontend.effort, 'ultra');

  assert.equal(saved.roles.qa.cli, 'agy');
  assert.equal(saved.roles.qa.model, 'gemini-4-neon-high');
  assert.equal(saved.roles.qa.effort, undefined);

  assert.equal(saved.roles.security.model, 'gemini-4-neon-xhigh');
  assert.equal(saved.roles.reviewer.cli, 'codex');
  assert.equal(saved.roles.reviewer.model, 'gpt-5.3-codex');
  assert.equal(saved.roles.reviewer.effort, 'xhigh');
  assert.equal(saved.roles.mobile.enabled, false);

  assert.ok(probedCalls.some((p) => p.cli === 'claude' && p.model === 'claude-fable-5-2' && p.effort === 'max'));
  assert.ok(probedCalls.some((p) => p.cli === 'agy' && p.model === 'gemini-4-neon-high' && p.effort === undefined));
});

test('runTeamSetup throws when no supported AI CLI is found and respects --dry-run', async () => {
  const proj = makeTempDir('sdlc-kit-empty-');
  await assert.rejects(
    () =>
      runTeamSetup({
        cwd: proj,
        detectClis: () => [
          { id: 'claude', label: 'Claude Code', binary: 'claude', available: false, binaryPath: null },
        ],
        write: () => {},
      }),
    /No supported AI CLI found/,
  );

  const res = await runTeamSetup({
    cwd: proj,
    homeDir: proj,
    scope: 'global',
    probe: false,
    dryRun: true,
    detectClis: () => [
      { id: 'claude', label: 'Claude Code', binary: 'claude', available: true, binaryPath: '/usr/bin/claude' },
    ],
    discoverModels: () => ({
      models: ['opus'],
      modelOptions: [{ id: 'opus', efforts: ['high', 'max'], defaultEffort: 'high', effortMode: 'flag' }],
      source: 'curated',
    }),
    inspect: () => ({
      mode: 'single-repo',
      stacks: ['node'],
      packageManager: 'npm',
      commands: {},
      profiles: [],
      hasCi: false,
      hasE2e: false,
      docs: [],
    }),
    prompt: async () => '',
    write: () => {},
  });
  assert.equal(res.wrote, false);
  assert.equal(fs.existsSync(res.targetPath), false);
});

test('parseArgs supports short subcommands and CLI --detect-clis reports 12 agents', () => {
  const parsed = parseArgs(['--setup-team', '--global', '--no-probe']);
  assert.equal(parsed.setupTeam, true);
  assert.equal(parsed.global, true);
  assert.equal(parsed.noProbe, true);
  assert.equal(parseArgs(['--detect-clis']).detectClis, true);

  const shortTeam = parseArgs(['team', '-p', '--no-probe']);
  assert.equal(shortTeam.setupTeam, true);
  assert.deepEqual(shortTeam.targets, ['project']);
  assert.equal(shortTeam.noProbe, true);
  assert.equal(parseArgs(['team', '-g']).global, true);
  assert.equal(parseArgs(['clis']).detectClis, true);
  assert.equal(parseArgs(['doctor']).doctor, true);
  assert.equal(parseArgs(['inspect']).inspect, true);

  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist', 'bin', 'cli.js');
  const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-kit-detect-home-'));
  after(() => fs.rmSync(isoHome, { recursive: true, force: true }));
  const out = execFileSync(process.execPath, [cliPath, '--detect-clis'], {
    encoding: 'utf8',
    cwd: isoHome,
    env: { ...process.env, HOME: isoHome, USERPROFILE: isoHome },
  });
  const json = JSON.parse(out) as { clis: Array<DetectedCli & { modelOptions?: unknown[] }> };
  assert.equal(json.clis.length, 12);
  for (const id of ['copilot', 'gemini', 'aider', 'goose', 'cline', 'roo', 'plandex', 'amp']) {
    assert.ok(
      json.clis.some((c) => c.id === id),
      `missing ${id}`,
    );
  }
  assert.ok(json.clis.every((c) => Array.isArray(c.modelOptions)));
});

test('runTeamSetup supports 0) Custom CLI and skips probe cleanly', async () => {
  const proj = makeTempDir('sdlc-kit-custom-cli-');
  const detected: DetectedCli[] = [
    { id: 'claude', label: 'Claude Code', binary: 'claude', available: true, binaryPath: '/usr/bin/claude' },
  ];
  // tech-lead: y, 0 (Custom CLI), "my-agent", "my-model"; rest disabled; save project(1)
  const answers = ['y', '0', 'my-agent', 'my-model', 'n', 'n', 'n', 'n', 'n', 'n', 'n', '1'];
  let i = 0;
  const res = await runTeamSetup({
    cwd: proj,
    homeDir: proj,
    detectClis: () => detected,
    inspect: () => ({
      mode: 'single-repo',
      stacks: ['node'],
      packageManager: 'npm',
      commands: {},
      profiles: [],
      hasCi: false,
      hasE2e: false,
      docs: [],
    }),
    prompt: async () => answers[i++] ?? '',
    write: () => {},
  });
  assert.equal(res.wrote, true);
  assert.equal(res.config.roles['tech-lead']?.cli, 'my-agent');
  assert.equal(res.config.roles['tech-lead']?.model, 'my-model');
});

test('runTeamSetup gives up on a custom CLI whose model answers stay empty', async () => {
  const proj = makeTempDir('sdlc-kit-custom-empty-');
  const detected: DetectedCli[] = [
    { id: 'claude', label: 'Claude Code', binary: 'claude', available: true, binaryPath: '/usr/bin/claude' },
  ];
  const answers = ['y', '0', 'my-agent'];
  let i = 0;
  let calls = 0;
  await assert.rejects(
    runTeamSetup({
      cwd: proj,
      homeDir: proj,
      detectClis: () => detected,
      inspect: () => ({
        mode: 'single-repo',
        stacks: ['node'],
        packageManager: 'npm',
        commands: {},
        profiles: [],
        hasCi: false,
        hasE2e: false,
        docs: [],
      }),
      prompt: async () => {
        calls += 1;
        return answers[i++] ?? '';
      },
      write: () => {},
    }),
  );
  assert.ok(calls < 20, `prompted ${calls} times`);
});

test('runTeamSetup retries interactively when a model probe fails', async () => {
  const proj = makeTempDir('sdlc-kit-retry-');
  const detected: DetectedCli[] = [
    { id: 'copilot', label: 'GitHub Copilot CLI', binary: 'copilot', available: true, binaryPath: '/usr/bin/copilot' },
  ];
  // First 7 roles disabled or default; only tech-lead enabled with model #1 (unavailable), then retry with model #2
  // tech-lead: y, copilot(1), model#1, effort=low(1); backend..reviewer: n;
  // probe fails -> fix=y, copilot(1), model#2, effort=low(1) -> probe passes -> save project(1)
  const answers = ['y', '1', '1', '1', 'n', 'n', 'n', 'n', 'n', 'n', 'n', 'y', '1', '2', '1', '1'];
  let idx = 0;

  const res = await runTeamSetup({
    cwd: proj,
    homeDir: proj,
    detectClis: () => detected,
    discoverModels: () => ({
      models: ['unavailable-model', 'gpt-5.3-codex'],
      modelOptions: [
        { id: 'unavailable-model', efforts: ['low', 'high'], defaultEffort: 'low', effortMode: 'flag' },
        { id: 'gpt-5.3-codex', efforts: ['low', 'high'], defaultEffort: 'low', effortMode: 'flag' },
      ],
      source: 'cli',
    }),
    probeModel: (cli, model, effort) => ({
      cli,
      model,
      ...(effort ? { effort } : {}),
      ok: model === 'gpt-5.3-codex',
      resumeSupported: true,
      output: model === 'gpt-5.3-codex' ? 'PONG' : 'Error: Model not available',
    }),
    inspect: () => ({
      mode: 'single-repo',
      stacks: ['node'],
      packageManager: 'npm',
      commands: {},
      profiles: [],
      hasCi: false,
      hasE2e: false,
      docs: [],
    }),
    prompt: async () => answers[idx++] ?? '',
    write: () => {},
  });

  assert.equal(res.wrote, true);
  assert.equal(res.config.roles['tech-lead']?.model, 'gpt-5.3-codex');
  assert.equal(res.config.roles['tech-lead']?.effort, 'low');
});

test('CLI --setup-team supports non-TTY piped stdin with --project --dry-run --no-probe', () => {
  const proj = makeTempDir('sdlc-kit-piped-');
  const binDir = makeTempDir('sdlc-kit-piped-bin-');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'claude.cmd'), '@echo off\r\necho --effort ^<level^> (low, medium, high)\r\n');
  } else {
    createMockBin(binDir, 'claude', '#!/bin/sh\necho "--effort <level> (low, medium, high)"\n');
  }

  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist', 'bin', 'cli.js');
  // Accept defaults (newlines) for all 8 roles
  const piped = '\n'.repeat(40);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: proj, USERPROFILE: proj };
  const existingPath = env.PATH ?? env.Path ?? '';
  delete env.Path;
  env.PATH = `${binDir}${path.delimiter}${existingPath}`;

  const out = execFileSync(process.execPath, [cliPath, '--setup-team', '--project', '--dry-run', '--no-probe'], {
    cwd: proj,
    encoding: 'utf8',
    input: piped,
    env,
  });
  assert.ok(out.includes('Active roster:'));
  assert.ok(out.includes('[dry-run] Would write'));
  assert.equal(fs.existsSync(path.join(proj, '.sdlc', 'team.json')), false);
});

test('runTeamSetup confirms before overwriting existing team.json unless --force is set', async () => {
  const proj = makeTempDir('sdlc-kit-overwrite-');
  const teamPath = path.join(proj, '.sdlc', 'team.json');
  fs.mkdirSync(path.dirname(teamPath), { recursive: true });
  const sentinel = JSON.stringify({ version: 1, roles: { custom: { cli: 'claude', model: 'opus', paths: [] } } });
  fs.writeFileSync(teamPath, sentinel, 'utf8');

  const detected: DetectedCli[] = [
    { id: 'claude', label: 'Claude Code', binary: 'claude', available: true, binaryPath: '/usr/bin/claude' },
  ];
  const baseOpts = {
    cwd: proj,
    homeDir: proj,
    scope: 'project' as const,
    probe: false,
    refresh: true,
    detectClis: () => detected,
    discoverModels: () => ({
      models: ['opus'],
      modelOptions: [{ id: 'opus', efforts: ['high'], defaultEffort: 'high', effortMode: 'flag' as const }],
      source: 'curated' as const,
    }),
    inspect: () => ({
      mode: 'single-repo' as const,
      stacks: ['node'],
      packageManager: 'npm',
      commands: {},
      profiles: [],
      hasCi: false,
      hasE2e: false,
      docs: [],
    }),
    write: () => {},
  };

  // 1) Decline overwrite -> keeps original sentinel file
  // tech-lead: y, claude(1), opus(1) [single effort auto-selected]; 7 other roles: n; overwrite: n
  const declineAnswers = ['y', '1', '1', 'n', 'n', 'n', 'n', 'n', 'n', 'n', 'n'];
  let idx1 = 0;
  const declined = await runTeamSetup({
    ...baseOpts,
    prompt: async () => declineAnswers[idx1++] ?? '',
  });
  assert.equal(declined.wrote, false);
  assert.equal(fs.readFileSync(teamPath, 'utf8'), sentinel);

  // 2) Confirm overwrite -> writes updated config
  const acceptAnswers = ['y', '1', '1', 'n', 'n', 'n', 'n', 'n', 'n', 'n', 'y'];
  let idx2 = 0;
  const accepted = await runTeamSetup({
    ...baseOpts,
    prompt: async () => acceptAnswers[idx2++] ?? '',
  });
  assert.equal(accepted.wrote, true);
  assert.notEqual(fs.readFileSync(teamPath, 'utf8'), sentinel);

  // 3) force: true -> overwrites without asking
  fs.writeFileSync(teamPath, sentinel, 'utf8');
  const forcedAnswers = ['y', '1', '1', 'n', 'n', 'n', 'n', 'n', 'n', 'n'];
  let idx3 = 0;
  const forced = await runTeamSetup({
    ...baseOpts,
    force: true,
    prompt: async () => forcedAnswers[idx3++] ?? '',
  });
  assert.equal(forced.wrote, true);
  assert.notEqual(fs.readFileSync(teamPath, 'utf8'), sentinel);
});

test('slash command aliases, English reference table, and CLI / palette output', () => {
  assert.equal(parseArgs(['refresh', '-p']).refresh, true);
  assert.equal(parseArgs(['/refresh', '-g']).setupTeam, true);
  assert.equal(parseArgs(['/refresh', '-g']).global, true);
  assert.equal(parseArgs(['--refresh']).refresh, true);
  assert.equal(parseArgs(['/team']).setupTeam, true);
  assert.equal(parseArgs(['/clis']).detectClis, true);
  assert.equal(parseArgs(['/doctor']).doctor, true);
  assert.equal(parseArgs(['/inspect']).inspect, true);
  assert.equal(parseArgs(['/']).slashPalette, true);
  assert.equal(parseArgs(['commands']).slashPalette, true);
  assert.equal(parseArgs(['/help']).slashPalette, true);

  const cmds = getSlashCommands(DEFAULT_PACKAGE_ROOT);
  const cliCmds = cmds.filter((c) => c.kind === 'cli');
  const wfCmds = cmds.filter((c) => c.kind === 'workflow');
  assert.equal(cliCmds.length, 8);
  assert.equal(wfCmds.length, 13);
  assert.ok(wfCmds.some((c) => c.command === '/sdlc-refresh'));
  assert.ok(wfCmds.some((c) => c.command === '/sdlc-audit'));
  assert.ok(wfCmds.some((c) => c.command === '/sdlc-issues'));
  assert.ok(cmds.every((c) => c.description.trim().length > 10));

  const rendered = formatSlashCommandReference(cmds);
  assert.ok(rendered.includes('Slash Commands Reference'));
  assert.ok(rendered.includes('/refresh'));
  assert.ok(rendered.includes('/sdlc-refresh'));

  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist', 'bin', 'cli.js');
  const out = execFileSync(process.execPath, [cliPath, '/'], { encoding: 'utf8' });
  assert.ok(out.includes('Slash Commands Reference'));
  assert.ok(out.includes('/refresh'));
  assert.ok(out.includes('/sdlc-start-orchestration'));
});

test('runTeamSetup supports single-role edit (opts.role) preserving other roles', async () => {
  const home = makeTempDir('sdlc-role-home-');
  const proj = makeTempDir('sdlc-role-proj-');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  const teamPath = path.join(proj, '.sdlc', 'team.json');
  fs.writeFileSync(
    teamPath,
    JSON.stringify({
      version: 1,
      roles: {
        'tech-lead': { cli: 'claude', model: 'opus', enabled: true, paths: [] },
        backend: { cli: 'codex', model: 'gpt-5.4', enabled: true, paths: ['src/'] },
      },
    }),
  );

  // Enable & configure only devops via single-role edit
  const answers = ['y', 'copilot', 'gpt-5.4', 'medium', '.github/', 'y'];
  let idx = 0;
  const res = await runTeamSetup({
    cwd: proj,
    homeDir: home,
    scope: 'project',
    role: 'devops',
    probe: false,
    detectClis: () => [
      { id: 'claude', label: 'Claude Code', binary: 'claude', available: true, binaryPath: '/bin/claude' },
      { id: 'copilot', label: 'GitHub Copilot CLI', binary: 'copilot', available: true, binaryPath: '/bin/copilot' },
    ],
    discoverModels: () => ({
      models: ['gpt-5.4'],
      modelOptions: [{ id: 'gpt-5.4', efforts: ['low', 'medium', 'high'], effortMode: 'flag' }],
      source: 'cli',
    }),
    prompt: async () => answers[idx++] ?? '',
    write: () => {},
  });

  assert.equal(res.wrote, true);
  assert.equal(res.config.roles['tech-lead']?.model, 'opus');
  assert.equal(res.config.roles.backend?.cli, 'codex');
  assert.equal(res.config.roles.devops?.cli, 'copilot');
  assert.equal(res.config.roles.devops?.effort, 'medium');
});

test('auto preset never gives Amp a read-only role', () => {
  const cli = (id: string) => ({ id, name: id, available: true, models: ['m'], modelOptions: [] });
  const context = { mode: 'single-repo' };
  const build = (ids: string[]) =>
    buildAutoPresetRoster(
      ids.map(cli) as unknown as Parameters<typeof buildAutoPresetRoster>[0],
      context as unknown as Parameters<typeof buildAutoPresetRoster>[1],
    );

  const ampOnly = build(['amp']);
  assert.equal(ampOnly.reviewer?.enabled, false);
  assert.equal(ampOnly.security?.enabled, false);
  assert.equal(ampOnly.backend?.cli, 'amp');

  const mixed = build(['amp', 'claude']);
  assert.equal(mixed.reviewer?.cli, 'claude');
  assert.equal(mixed.security?.cli, 'claude');
});

test('runTeamSetup keeps unrelated top-level keys such as budget when rewriting', async () => {
  const proj = makeTempDir('sdlc-kit-keep-budget-');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({ version: 1, budget: { maxCostUsd: 1 }, roles: {} }),
  );
  const detected: DetectedCli[] = [
    { id: 'claude', label: 'Claude Code', binary: 'claude', available: true, binaryPath: '/usr/bin/claude' },
  ];
  const answers = ['y', '0', 'my-agent', 'my-model', 'n', 'n', 'n', 'n', 'n', 'n', 'n', '1'];
  let i = 0;
  const res = await runTeamSetup({
    cwd: proj,
    homeDir: proj,
    force: true,
    detectClis: () => detected,
    inspect: () => ({
      mode: 'single-repo',
      stacks: ['node'],
      packageManager: 'npm',
      commands: {},
      profiles: [],
      hasCi: false,
      hasE2e: false,
      docs: [],
    }),
    prompt: async () => answers[i++] ?? '',
    write: () => {},
  });
  assert.equal(res.wrote, true);
  const saved = JSON.parse(fs.readFileSync(path.join(proj, '.sdlc', 'team.json'), 'utf8'));
  assert.deepEqual(saved.budget, { maxCostUsd: 1 });
});
