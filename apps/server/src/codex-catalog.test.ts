import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { createCodexCatalog, defaultModel, enabledSkills } from './codex-catalog.ts';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

const methods = (wire: Wire[]) => wire.flatMap((line) => (line.method ? [line.method] : []));
type Wire = {
  pid?: number;
  argv?: string[];
  cwd: string;
  env?: Record<string, string | boolean>;
  method?: string;
  params?: Record<string, unknown>;
};

async function fixture(scenario: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(homedir(), '.acocrew-codex-catalog-'));
  roots.push(dir);
  const home = await realpath(dir);
  const binary = join(home, 'fake-codex');
  const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter);
  vi.stubEnv('CODEX_CATALOG_TEST_HOME', home);
  vi.stubEnv('CODEX_HOME', '.acocrew-native-config');
  vi.stubEnv('CODEX_CATALOG_TEST_KEY', 'sentinel');
  vi.stubEnv('PATH', `.${delimiter}${path}${delimiter}bin`);
  const codexHome = join(process.cwd(), '.acocrew-native-config');
  const file = join(home, 'scenario.json');
  await writeFile(file, JSON.stringify(scenario));
  await writeFile(
    binary,
    String.raw`#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const input = require('node:readline').createInterface({ input: process.stdin });
const root = process.env.CODEX_CATALOG_TEST_HOME;
const scenario = JSON.parse(readFileSync(join(root, 'scenario.json'), 'utf8'));
const cwd = process.cwd();
const argv = process.argv.slice(2);
const write = (message) => appendFileSync(join(root, 'wire.jsonl'), JSON.stringify({ cwd, ...message }) + '\n');
write({ pid: process.pid, argv, env: {
  home: process.env.CODEX_HOME, path: process.env.PATH, providerKey: process.env.CODEX_CATALOG_TEST_KEY === 'sentinel',
} });
const guard = {};
for (const arg of argv.slice(4).filter((arg) => arg !== '-c')) {
  const separator = arg.indexOf('=');
  const parts = arg.slice(0, separator).split('.');
  const key = parts.pop();
  const target = parts.reduce((node, part) => (node[part] ??= {}), guard);
  target[key] = JSON.parse(arg.slice(separator + 1));
}
input.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  write({ method, params });
  const reply = (result) => process.stdout.write(JSON.stringify({ id, result }) + '\n');
  if (scenario.hang === method) {
    setInterval(() => {}, 1000);
    return;
  }
  switch (method) {
    case 'initialize': return setTimeout(() => reply({}), scenario.initializeDelay ?? 0);
    case 'initialized': return;
    case 'config/read': return reply({ config: { ...guard, ...scenario.config } });
    case 'model/list': return reply(scenario.pages?.[params.cursor ?? 'first'] ?? { data: [], nextCursor: null });
    case 'skills/list': return reply({ data: [
      { cwd: join(cwd, 'another-worktree'), skills: [{ enabled: true, name: 'other', path: join(cwd, 'not-this-skill') }] },
      { cwd, skills: [
        { enabled: true, name: 'notes', path: join(cwd, 'notes', 'SKILL.md'), description: 'Write notes', extra: true },
        { enabled: true, name: 'duplicate', path: join(cwd, 'notes', 'SKILL.md'), description: 'Ignore duplicate' },
        { enabled: false, name: 'disabled', path: join(cwd, 'disabled', 'SKILL.md') },
        { name: 'missing-enabled', path: join(cwd, 'other', 'SKILL.md') },
        { enabled: true, name: 'relative', path: 'relative/SKILL.md' },
      ] },
    ] });
    default: process.exitCode = 9;
  }
});
`,
    { mode: 0o755 },
  );
  const wire = async (): Promise<Wire[]> => {
    const data = await readFile(join(home, 'wire.jsonl'), 'utf8');
    return data
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  };
  return { catalog: createCodexCatalog(binary, home), wire, home, path, codexHome, file };
}

const reasoning = (...efforts: string[]) => efforts.map((reasoningEffort) => ({ reasoningEffort, description: '' }));
const model = {
  id: 'another-picker-id',
  model: 'native/custom',
  displayName: 'Custom model',
  description: 'Native provider entry',
  supportedReasoningEfforts: reasoning('minimal', 'high'),
  defaultReasoningEffort: 'high',
};
const note = (dir: string) => [{ name: 'notes', path: join(dir, 'notes', 'SKILL.md'), description: 'Write notes' }];
const expectExited = (wire: Wire[]) => {
  const pids = wire.flatMap((entry) => (entry.pid ? [entry.pid] : []));
  expect(pids.length).toBeGreaterThan(0);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
};

test('loads all native model pages once, with exact capabilities and configured defaults', async () => {
  const f = await fixture({
    config: { model: model.model, model_reasoning_effort: 'minimal', model_provider: 'already-configured' },
    pages: {
      first: {
        data: [
          { id: 'picker-default-id', model: 'bundled', isDefault: true, additionalSpeedTiers: ['fast'] },
          { id: 'picker-only-id', isDefault: true },
        ],
        nextCursor: 'opaque+cursor=',
      },
      'opaque+cursor=': {
        data: [
          { ...model, serviceTiers: [{ id: 'priority' }], inputModalities: ['text', 'image'] },
          {
            model: 'flex',
            inputModalities: ['text'],
            serviceTiers: [{ id: 'flex', name: 'Fast' }],
            additionalSpeedTiers: ['faster'],
          },
          { model: 'speed', serviceTiers: [{ id: 'fast' }] },
          { model: 'hidden', hidden: true },
          { model: 'native/custom', displayName: 'Duplicate' },
        ],
        nextCursor: null,
      },
    },
  });
  const [first, same] = await Promise.all([f.catalog.models(), f.catalog.models()]);
  expect(same).toEqual(first);
  expect(await f.catalog.models()).toEqual(first);
  expect(first).toMatchObject([
    {
      id: 'codex-default',
      name: 'Codex default',
      hint: 'Uses Custom model',
      defaultEffort: 'minimal',
      efforts: ['minimal', 'high'],
      fast: true,
    },
    { id: 'bundled', fast: false, efforts: [] },
    {
      id: 'native/custom',
      name: 'Custom model',
      hint: 'Native provider entry',
      defaultEffort: 'high',
      efforts: ['minimal', 'high'],
      fast: true,
    },
    { id: 'flex', fast: false, imageInput: false },
    { id: 'speed', fast: false },
  ]);
  const wire = await f.wire();
  expect(wire.filter((line) => line.pid)).toHaveLength(1);
  expect(methods(wire)).toEqual(['initialize', 'initialized', 'config/read', 'model/list', 'model/list']);
  expect(wire[0]).toMatchObject({ cwd: f.home, env: { home: f.codexHome, providerKey: true, path: f.path } });
  expect(wire[0].argv?.slice(0, 4)).toEqual([
    'app-server',
    '--stdio',
    '-c',
    `projects={${JSON.stringify(f.home)}={trust_level="untrusted"}}`,
  ]);
  expect(wire[0].argv?.filter((arg) => /proxy|model_provider|forced_login|model_catalog/.test(arg))).toEqual([]);
  expect(wire.find((line) => line.method === 'config/read')?.params).toEqual({ cwd: f.home, includeLayers: false });
  expect(wire.filter((line) => line.method === 'model/list').map((line) => line.params)).toEqual([
    { includeHidden: false, limit: 100 },
    { includeHidden: false, limit: 100, cursor: 'opaque+cursor=' },
  ]);
  expectExited(wire);
});

test('keeps an unlisted configured alias without borrowing the generic fallback model capabilities', async () => {
  const response = { data: [{ ...model, isDefault: true }] };
  const config = { model: 'private-model', model_provider: 'custom', model_reasoning_effort: 'minimal' };
  const f = await fixture({ config, pages: { first: response } });
  expect(await f.catalog.models()).toMatchObject([
    { id: 'codex-default', fast: false, efforts: [], defaultEffort: undefined },
    { id: model.model, defaultEffort: 'high' },
  ]);
  expect(defaultModel(config, response)).toBe('private-model');
  expect(defaultModel({ model: null }, response)).toBe(model.model);
  expect(defaultModel({}, { data: [{ id: 'not-a-slug', isDefault: true }] })).toBeUndefined();
});

test('serializes the first startup, then caches skills by real worktree scope', async () => {
  const f = await fixture({ initializeDelay: 75 });
  const first = join(f.home, 'first');
  const alias = join(f.home, 'alias');
  const second = join(f.home, 'second');
  await Promise.all([mkdir(first), mkdir(second), symlink(first, alias)]);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  await expect(
    Promise.all([f.catalog.skills(first), f.catalog.skills(alias), f.catalog.skills(second)]),
  ).resolves.toEqual([note(first), note(first), note(second)]);
  clock.mockReturnValue(now + 1_000);
  expect(await f.catalog.skills(alias)).toEqual(note(first));
  expect(await f.catalog.skills(join(f.home, 'missing'))).toEqual([]);
  clock.mockReturnValue(now + 31_000);
  expect(await f.catalog.skills(first)).toEqual(note(first));
  const wire = await f.wire();
  expect(wire.slice(0, 4).map((line) => line.method)).toEqual([undefined, 'initialize', 'initialized', 'config/read']);
  const scopes = wire.filter((line) => line.pid).map(({ cwd }) => cwd);
  expect(scopes).toHaveLength(3);
  expect(scopes.sort()).toEqual([first, first, second]);
  for (const line of wire.filter((line) => line.method === 'skills/list')) {
    expect(line.params).toEqual({ cwds: [line.cwd], forceReload: true });
  }
  expect(enabledSkills({ data: [{ cwd: second, skills: note(second) }] }, first)).toEqual([]);
  expectExited(wire);
});

test('evicts old skill scopes rather than retaining every worktree', async () => {
  const f = await fixture();
  const dirs = Array.from({ length: 33 }, (_, index) => join(f.home, `checkout-${index}`));
  await Promise.all(dirs.map((dir) => mkdir(dir)));
  const oldest = dirs[0];
  await f.catalog.skills(oldest);
  for (let i = 1; i < 32; i += 8)
    await Promise.all(dirs.slice(i, Math.min(i + 8, 32)).map((dir) => f.catalog.skills(dir)));
  await f.catalog.skills(dirs[32]);
  await f.catalog.skills(oldest);
  const wire = await f.wire();
  expect(wire.filter((line) => line.pid)).toHaveLength(34);
  expect(wire.filter((line) => line.pid && line.cwd === oldest)).toHaveLength(2);
  expectExited(wire);
});

test('does not query metadata when Codex did not apply the required settings', async () => {
  const f = await fixture({ config: { web_search: 'live' } });
  expect(await f.catalog.models()).toMatchObject([{ id: 'codex-default', fast: false }]);
  expect(await f.catalog.skills(f.home)).toEqual([]);
  const wire = await f.wire();
  expect(methods(wire)).toEqual([
    'initialize',
    'initialized',
    'config/read',
    'initialize',
    'initialized',
    'config/read',
  ]);
  expectExited(wire);
});

test('discards a repeated cursor rather than serving an incomplete catalog', async () => {
  const page = { data: [model], nextCursor: 'repeat' };
  const f = await fixture({ pages: { first: page, repeat: page } });
  expect(await f.catalog.models()).toMatchObject([{ id: 'codex-default' }]);
  const wire = await f.wire();
  expect(methods(wire).filter((method) => method === 'model/list')).toHaveLength(2);
  expectExited(wire);
});

test('kills a hung metadata process, coalesces retries briefly, and can recover', async () => {
  const f = await fixture({ hang: 'model/list' });
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const [first, second] = await Promise.all([f.catalog.models(), f.catalog.models()]);
  expect(first).toMatchObject([{ id: 'codex-default' }]);
  expect(second).toEqual(first);
  expect(await f.catalog.models()).toEqual(first);
  const wire = await f.wire();
  expect(wire.filter((line) => line.pid)).toHaveLength(1);
  expectExited(wire);
  await writeFile(f.file, JSON.stringify({ pages: { first: { data: [{ ...model, isDefault: true }] } } }));
  clock.mockReturnValue(now + 3_000);
  expect(await f.catalog.models()).toMatchObject([{ id: 'codex-default', defaultEffort: 'high' }, { id: model.model }]);
  expect((await f.wire()).filter((line) => line.pid)).toHaveLength(2);
  expectExited(await f.wire());
}, 10_000);
