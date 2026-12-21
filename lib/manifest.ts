import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from './fs-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function findPackageRoot(start: string): string {
  let dir = start;
  while (!fs.existsSync(path.join(dir, 'package.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`package.json not found above ${start}`);
    dir = parent;
  }
  return dir;
}

export const DEFAULT_PACKAGE_ROOT = findPackageRoot(__dirname);

export const SKILL_NAMES = ['sdlc-workflow', 'sdlc-orchestrator'];
export const COMMAND_FILES = [
  'sdlc-spec.md',
  'sdlc-start.md',
  'sdlc-handoff.md',
  'sdlc-pickup.md',
  'sdlc-handoff-pr.md',
  'sdlc-adr.md',
  'sdlc-qa.md',
  'sdlc-review.md',
  'sdlc-ship.md',
  'sdlc-start-orchestration.md',
  'sdlc-refresh.md',
  'sdlc-audit.md',
  'sdlc-issues.md',
];
export const AGENT_FILES = ['sdlc-reviewer.md', 'sdlc-tester.md'];

export const ANTIGRAVITY_SKILLS_DIR = ['.gemini', 'config', 'skills'];

export const PROJECT_GITIGNORE_ENTRIES = [
  '.claude/HANDOFF.md',
  '.claude/tasks/',
  'CLAUDE.local.md',
  '.claude/settings.local.json',
];

export const MANIFEST_NAME = path.join('.sdlc-kit', 'manifest.json');
export const PRE_RENAME_MANIFEST_NAME = path.join('.agent-sdlc', 'manifest.json');
export const LOCAL_PROMPT_NAME = path.join('.sdlc-kit', 'LOCAL_PROMPT.md');
export const PRE_RENAME_LOCAL_PROMPT_NAME = path.join('.agent-sdlc', 'LOCAL_PROMPT.md');

export interface SettingsRecord {
  model: boolean;
  env: string[];
  statusLine: boolean;
}

export interface Manifest {
  version: string | null;
  files: Record<string, string>;
  settings: SettingsRecord | null;
}

export function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function readPackageVersion(packageRoot: string): string {
  return JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version;
}

export function loadManifest(homeDir: string): Manifest {
  for (const name of [MANIFEST_NAME, PRE_RENAME_MANIFEST_NAME]) {
    const file = path.join(homeDir, name);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // missing: try the pre-rename location
    }
    let m: { version?: unknown; files?: unknown; settings?: unknown };
    try {
      m = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Corrupt manifest ${file}: ${err instanceof Error ? err.message : String(err)} (fix or delete it, then retry)`,
      );
    }
    const files: Record<string, string> = {};
    if (m && typeof m.files === 'object' && m.files !== null && !Array.isArray(m.files)) {
      for (const [key, hash] of Object.entries(m.files)) {
        // Only normalized absolute paths are ownership records; anything else (e.g. `a/../b`) is ignored.
        if (typeof hash === 'string' && path.isAbsolute(key) && path.normalize(key) === key) files[key] = hash;
      }
    }
    return {
      version: typeof m?.version === 'string' ? m.version : null,
      files,
      settings: (m?.settings as SettingsRecord | null | undefined) ?? null,
    };
  }
  return { version: null, files: {}, settings: null };
}

export function removeManifestFile(homeDir: string, name: string): void {
  const file = path.join(homeDir, name);
  fs.rmSync(file, { force: true });
  try {
    fs.rmdirSync(path.dirname(file));
  } catch {
    // directory not empty or already gone
  }
}

export function saveManifest(homeDir: string, manifest: Manifest, version: string, dryRun: boolean): void {
  if (dryRun) return;
  const file = path.join(homeDir, MANIFEST_NAME);
  if (Object.keys(manifest.files).length === 0 && !manifest.settings) {
    removeManifestFile(homeDir, MANIFEST_NAME);
    removeManifestFile(homeDir, PRE_RENAME_MANIFEST_NAME);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = { version, files: manifest.files, settings: manifest.settings };
  writeFileAtomic(file, `${JSON.stringify(body, null, 2)}\n`);
  removeManifestFile(homeDir, PRE_RENAME_MANIFEST_NAME);
}
