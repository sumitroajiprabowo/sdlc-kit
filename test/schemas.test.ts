import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  ALLOWED_STEP_TYPES,
  JOIN_MODES,
  type RosterRole,
  validateWorkflow,
  type WorkflowDef,
  type WorkflowStep,
} from '../lib/check-run.js';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';
import { TEAM_SCHEMA_URL, type TeamConfig } from '../lib/team-setup.js';

type ObjectSchema = {
  $id: string;
  properties: Record<string, { enum?: string[] }>;
  $defs: Record<string, { properties: Record<string, { enum?: string[] }> }>;
};

const readJson = <T>(...segments: string[]): T =>
  JSON.parse(fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, ...segments), 'utf8')) as T;

const team = readJson<ObjectSchema>('schemas', 'team.schema.json');
const workflow = readJson<ObjectSchema>('schemas', 'workflow.schema.json');
const keys = (record: Record<string, unknown> | undefined): string[] => Object.keys(record ?? {}).sort();

// The Record types make the compiler fail here when a field is added to or removed from an interface.
test('team schema lists exactly the TeamConfig and role fields', () => {
  const config: Record<keyof TeamConfig, true> = { $schema: true, version: true, budget: true, roles: true };
  const role: Record<keyof (RosterRole & { resume?: boolean }), true> = {
    cli: true,
    model: true,
    effort: true,
    enabled: true,
    repo: true,
    paths: true,
    resume: true,
  };
  assert.deepEqual(keys(team.properties), keys(config));
  assert.deepEqual(keys(team.$defs.role?.properties), keys(role));
  assert.equal(team.$id, TEAM_SCHEMA_URL);
});

test('workflow schema lists exactly the step fields and allowed values', () => {
  const step: Record<keyof WorkflowStep, true> = {
    id: true,
    type: true,
    role: true,
    panel: true,
    run: true,
    needs: true,
    when: true,
    join: true,
    conditional: true,
    artifacts: true,
    on_fail: true,
  };
  const properties = workflow.$defs.step?.properties;
  assert.deepEqual(keys(properties), keys(step));
  assert.deepEqual(properties?.type?.enum, [...ALLOWED_STEP_TYPES]);
  assert.deepEqual(properties?.join?.enum, [...JOIN_MODES]);
});

test('bundled workflows reference the published schema and still validate', () => {
  const dir = ['skills', 'sdlc-orchestrator', 'references', 'workflows'];
  for (const file of fs.readdirSync(path.join(DEFAULT_PACKAGE_ROOT, ...dir))) {
    const def = readJson<WorkflowDef & { $schema?: string }>(...dir, file);
    assert.equal(def.$schema, workflow.$id, file);
    const errors: string[] = [];
    validateWorkflow(def.name, def.steps, errors);
    assert.deepEqual(errors, [], file);
  }
});

test('published package includes the schemas', () => {
  assert.ok(readJson<{ files: string[] }>('package.json').files.includes('schemas'));
});
