import type { Answer, Item } from '@acocrew/shared';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { codexCommandSuggestions, parseCodexCommand } from './codex-commands.ts';
import { CODEX_DEFAULT_MODEL, CodexTeardownError, createCodexTurn, findCodex, type CodexTurn } from './codex.ts';
import { openImages } from './images.ts';

type TurnParams = Parameters<CodexTurn>[0];
type Wire = {
  method?: string;
  params?: Record<string, unknown>;
  id?: string | number;
  result?: unknown;
  error?: unknown;
  pid?: number;
  env?: Record<string, string | boolean>;
  argv?: string[];
};
const model = CODEX_DEFAULT_MODEL;
const threadId = '019fed00-0000-7000-8000-000000000001';
const turnId = '019fed00-0000-7000-8000-000000000002';
const binary = fileURLToPath(new URL('./codex.fake.mjs', import.meta.url));
const folders: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(scenario: string, cli = binary) {
  const root = await mkdtemp(join(homedir(), '.acocrew-codex-test-'));
  folders.push(root);
  const home = join(root, '.codex');
  vi.stubEnv('HOME', root);
  vi.stubEnv('CODEX_HOME', undefined);
  const cwd = join(root, 'worktree');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  await writeFile(join(cwd, 'scenario'), scenario);
  const stop = new AbortController();
  const sessions: [string | null, string | undefined][] = [];
  const updates: { item: Item; save: boolean }[] = [];
  const run = createCodexTurn(cli);
  const call = (params?: Partial<TurnParams>) =>
    run({
      cwd,
      model,
      sessionId: null,
      text: 'hello',
      effort: 'high',
      access: 'ask',
      signal: stop.signal,
      onSession: (id, path) => {
        sessions.push([id, path]);
      },
      onItem: (item, save) => {
        updates.push({ item, save });
      },
      onApproval: async () => {
        throw new Error('Unexpected approval');
      },
      ...params,
    });
  const wire = async (): Promise<Wire[]> => {
    const data = await readFile(join(cwd, 'wire.jsonl'), 'utf8').catch(() => '');
    return data
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  return { call, wire, home, cwd, stop, sessions, updates };
}

const method = (wire: Wire[], name: string) => wire.find((line) => line.method === name);
const messages = (updates: Awaited<ReturnType<typeof fixture>>['updates']) =>
  updates.filter((event) => event.item.kind === 'message');
const expectExited = (wire: Wire[]) => {
  const pids = wire.flatMap((line) => (line.pid ? [line.pid] : []));
  expect(pids.length).toBeGreaterThan(0);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
};

test('parses only supported Codex slash commands and suggests both native actions', () => {
  expect(codexCommandSuggestions.map(({ trigger, name }) => `${trigger}${name}`)).toEqual(['/compact', '/review']);
  expect(parseCodexCommand(' /COMPACT ')).toEqual({ kind: 'compact' });
  expect(parseCodexCommand('/review')).toEqual({ kind: 'review', target: { type: 'uncommittedChanges' } });
  expect(parseCodexCommand('/review release/v2')).toEqual({
    kind: 'review',
    target: { type: 'baseBranch', branch: 'release/v2' },
  });
  expect(parseCodexCommand('Can you explain /compact?')).toBeNull();
  expect(parseCodexCommand('$review')).toBeNull();
  expect(() => parseCodexCommand('/compact now')).toThrow('Use /compact');
  expect(() => parseCodexCommand('/review --help')).toThrow('Use /review');
});

test('compact resumes an established thread and waits for an empty ack and the matching turn completion', async () => {
  const f = await fixture('compact');
  const onStarted = vi.fn();
  await expect(f.call({ sessionId: threadId, text: '/compact', onStarted })).resolves.toBe('completed');
  const wire = await f.wire();
  expect(method(wire, 'thread/resume')?.params?.threadId).toBe(threadId);
  expect(method(wire, 'thread/resume')?.params).not.toHaveProperty('serviceTier');
  expect(method(wire, 'thread/compact/start')?.params).toEqual({ threadId });
  expect(method(wire, 'turn/start')).toBeUndefined();
  expect(onStarted).toHaveBeenCalledOnce();
  expect(f.updates).toEqual([
    { item: expect.objectContaining({ kind: 'notice', text: 'Context compacted.' }), save: true },
  ]);
  expectExited(wire);
});

test.each([
  ['/compact', 'compact', { codexStandard: true }, 'default'],
  ['/review', 'review', { fast: true }, 'priority'],
])('%s applies explicit speed on the native resumed thread', async (text, scenario, settings, tier) => {
  const f = await fixture(scenario);
  await expect(f.call({ sessionId: threadId, text, ...settings })).resolves.toBe('completed');
  const params = method(await f.wire(), 'thread/resume')?.params;
  expect(params).toMatchObject({ threadId, serviceTier: tier });
  expect(params).not.toHaveProperty('model');
  expect(params).not.toHaveProperty('modelProvider');
});

test('compact needs native history and does not turn invalid commands into prompts', async () => {
  const f = await fixture('compact');
  await expect(f.call({ text: '/compact' })).rejects.toThrow('Send a message before compacting');
  await expect(f.call({ text: '/compact now' })).rejects.toThrow('Use /compact');
  await expect(f.call({ text: '/review --base main' })).rejects.toThrow('Use /review');
  expect(await f.wire()).toEqual([]);
});

test('stopping compact before its ack interrupts the turn from the start event', async () => {
  const f = await fixture('compact-stop');
  const result = f.call({ sessionId: threadId, text: '/compact' });
  await vi.waitFor(async () => expect(method(await f.wire(), 'thread/compact/start')).toBeDefined(), { interval: 10 });
  f.stop.abort();
  await expect(result).resolves.toBe('interrupted');
  const wire = await f.wire();
  expect(method(wire, 'turn/interrupt')?.params).toEqual({ threadId, turnId });
  expect(f.updates).toEqual([]);
  expectExited(wire);
});

test('stops inline review by its active ID and waits for completion on the review ID', async () => {
  const f = await fixture('review-stop');
  await expect(f.call({ text: '/review', onStarted: () => f.stop.abort() })).resolves.toBe('interrupted');
  const wire = await f.wire();
  expect(wire.filter((line) => line.method === 'turn/interrupt').map((line) => line.params)).toEqual([
    { threadId, turnId: 'internal-review-turn' },
  ]);
  expect(f.updates).toEqual([]);
  expectExited(wire);
});

test.each([
  ['/review', 'review', { type: 'uncommittedChanges' }],
  ['/review main', 'review-result-fallback', { type: 'baseBranch', branch: 'main' }],
])('runs %s through inline review and emits its result once', async (text, scenario, target) => {
  const f = await fixture(scenario);
  await expect(f.call({ text })).resolves.toBe('completed');
  const wire = await f.wire();
  expect(method(wire, 'review/start')?.params).toEqual({ threadId, delivery: 'inline', target });
  expect(method(wire, 'turn/start')).toBeUndefined();
  expect(f.sessions.at(-1)).toEqual([threadId, undefined]);
  expect(messages(f.updates)).toEqual([{ item: expect.objectContaining({ text: 'No review findings.' }), save: true }]);
  expectExited(wire);
});

test('uses the local Codex home and proxy, then saves the native ID, text and tools once', async () => {
  const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter);
  vi.stubEnv('PATH', `.${delimiter}${delimiter}${path}${delimiter}bin`);
  vi.stubEnv('CODEX_FAKE_PROVIDER_KEY', 'sentinel');
  vi.stubEnv('HTTPS_PROXY', 'https://example.invalid');
  const f = await fixture('normal');
  await expect(f.call()).resolves.toBe('completed');
  const wire = await f.wire();
  expect(f.sessions).toEqual([
    [threadId, join(f.home, `${threadId}.jsonl`)],
    [threadId, undefined],
  ]);
  expect(wire[0].env).toEqual({ HOME: join(f.home, '..'), PATH: path, testProviderKey: true, testProxy: true });
  expect(wire[0].argv?.slice(0, 4)).toEqual([
    'app-server',
    '--stdio',
    '-c',
    `projects={${JSON.stringify(f.cwd)}={trust_level="untrusted"}}`,
  ]);
  expect(wire[0].argv).not.toEqual(
    expect.arrayContaining([expect.stringMatching(/^(model_provider|openai_base_url|forced_login_method)=/)]),
  );
  expect(wire.flatMap((line) => (line.method ? [line.method] : []))).toEqual([
    'initialize',
    'initialized',
    'config/read',
    'thread/start',
    'turn/start',
  ]);
  expect(method(wire, 'initialize')?.params).toMatchObject({ capabilities: { experimentalApi: true } });
  expect(method(wire, 'thread/start')?.params).toEqual({
    cwd: f.cwd,
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'read-only',
    ephemeral: false,
  });
  expect(method(wire, 'turn/start')?.params).toEqual({
    threadId,
    input: [{ type: 'text', text: 'hello', text_elements: [] }],
    effort: 'high',
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
  });
  const text = messages(f.updates);
  expect(text).toMatchObject([
    { save: false, item: { by: 'codex', text: 'Hi' } },
    { save: false, item: { by: 'codex', text: 'Hi there' } },
    { save: true, item: { by: 'codex', text: 'Hi there!' } },
  ]);
  expect(new Set(text.map(({ item }) => item.id)).size).toBe(1);
  expect(f.updates.filter(({ item }) => item.kind === 'tool')).toMatchObject([
    { save: false, item: { name: 'Command', done: false } },
    { save: false, item: { name: 'Command', output: 'hello\n', done: false } },
    { save: true, item: { name: 'Command', output: 'hello\n', done: true, failed: false } },
    { save: true, item: { name: 'File changes', done: true, failed: true } },
  ]);
  expectExited(wire);
});

test.each([true, false])('sends local images without echoing the user message (with text: %s)', async (withText) => {
  const f = await fixture('attachments');
  const images = openImages(join(f.home, '..', 'uploads'));
  const png = await readFile(new URL('./fixtures/image.png', import.meta.url));
  const imagePaths = [images.save('png', png), images.save('png', png)].map((id) => images.find(id)!.file);
  const text = withText ? 'What is in these images?' : '';

  await expect(f.call({ text, imagePaths })).resolves.toBe('completed');
  expect(method(await f.wire(), 'turn/start')?.params?.input).toEqual([
    { type: 'localImage', path: imagePaths[0] },
    { type: 'localImage', path: imagePaths[1] },
    ...(withText ? [{ type: 'text', text, text_elements: [] }] : []),
  ]);
  expect(f.updates).toEqual([]);
});

test('disables each configured MCP server for both new and resumed threads', async () => {
  const f = await fixture('mcp-config');
  await expect(f.call()).resolves.toBe('completed');
  await expect(f.call({ sessionId: threadId })).resolves.toBe('completed');
  const wire = await f.wire();
  for (const request of ['thread/start', 'thread/resume']) {
    expect(method(wire, request)?.params?.config).toEqual({ mcp_servers: { personal: { enabled: false } } });
  }
});

test('routes native context and full plan updates only for the active Codex turn', async () => {
  const f = await fixture('context-plan');
  const onContext = vi.fn();
  await expect(f.call({ onContext })).resolves.toBe('completed');
  expect(onContext.mock.calls).toEqual([
    [24_000, 272_000],
    [0, null],
    [9_000, 272_000],
  ]);
  expect(f.updates.map(({ item, save }) => ({ ...item, save }))).toMatchObject([
    {
      id: 'todos',
      kind: 'todos',
      save: true,
      todos: [
        { id: '0', subject: 'Inspect the code', status: 'pending' },
        { id: '1', subject: 'Verify the change', status: 'pending' },
      ],
    },
    { id: 'todos', kind: 'todos', save: true, todos: [] },
    {
      id: 'todos',
      kind: 'todos',
      save: true,
      todos: [
        { id: '0', subject: 'Inspect the code', status: 'completed' },
        { id: '1', subject: 'Verify the change', status: 'in_progress' },
      ],
    },
  ]);
});

test('drains the child output pipe after the terminal event without publishing late rows', async () => {
  const f = await fixture('late-output');
  await expect(f.call()).resolves.toBe('completed');
  const wire = await f.wire();
  expect(wire).toContainEqual({ flushed: true });
  expect(f.updates).toEqual([]);
  expectExited(wire);
});

test('resumes the same native thread using a fresh child and never reuses transcript row IDs', async () => {
  const f = await fixture('normal');
  await expect(f.call()).resolves.toBe('completed');
  const first = messages(f.updates).at(-1)?.item;
  await expect(
    f.call({
      sessionId: threadId,
      previousModel: CODEX_DEFAULT_MODEL,
      previousEffort: 'high',
      model: 'legacy-model',
      access: 'full',
      effort: '',
      fast: true,
      text: 'follow-up',
    }),
  ).resolves.toBe('completed');
  const wire = await f.wire();
  expect(wire.filter((line) => line.method === 'thread/start')).toHaveLength(1);
  expect(f.sessions).toEqual([
    [threadId, join(f.home, `${threadId}.jsonl`)],
    [threadId, undefined],
    [threadId, undefined],
  ]);
  expect(method(wire, 'thread/resume')?.params).toMatchObject({
    threadId,
    excludeTurns: true,
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
  });
  expect(method(wire, 'thread/resume')?.params).not.toHaveProperty('model');
  expect(method(wire, 'thread/resume')?.params).not.toHaveProperty('modelProvider');
  expect(wire.filter((line) => line.method === 'turn/start')[1].params).toMatchObject({
    threadId,
    input: [{ text: 'follow-up' }],
    model: 'legacy-model',
    effort: 'low',
    serviceTierForTurn: 'priority',
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'dangerFullAccess' },
  });
  expect(messages(f.updates).at(-1)?.item.id).not.toEqual(first?.id);
  expect(new Set(wire.flatMap((line) => (line.pid ? [line.pid] : []))).size).toBe(2);
  expectExited(wire);
});

test('only an explicit Standard choice overrides the native tier with default', async () => {
  const f = await fixture('normal');
  await expect(f.call({ fast: false, codexStandard: true })).resolves.toBe('completed');
  expect(method(await f.wire(), 'turn/start')?.params).toHaveProperty('serviceTierForTurn', 'default');
});

test('looks up a mentioned skill in the running checkout and sends its native path', async () => {
  const f = await fixture('normal');
  await expect(f.call({ text: 'Use $fixture-skill and ignore $missing' })).resolves.toBe('completed');
  const wire = await f.wire();
  expect(method(wire, 'skills/list')?.params).toEqual({ cwds: [f.cwd], forceReload: true });
  expect(method(wire, 'turn/start')?.params).toMatchObject({
    input: [
      { type: 'text', text: 'Use $fixture-skill and ignore $missing' },
      { type: 'skill', name: 'fixture-skill', path: join(f.cwd, '.agents', 'skills', 'fixture-skill', 'SKILL.md') },
    ],
  });
});

test.each([
  ['hooks-config', 'features.hooks', false],
  ['shell-config', 'shell_environment_policy.include_only', false],
  ['wrong-sandbox', 'access settings', false],
  ['wrong-id', 'requested persistent, idle thread', true],
  ['resume-error', 'no rollout found', true],
] as const)('fails closed for %s without sending user input', async (scenario, error, resume) => {
  const f = await fixture(scenario);
  await expect(f.call({ sessionId: resume ? threadId : null })).rejects.toThrow(error);
  const wire = await f.wire();
  expect(method(wire, 'turn/start')).toBeUndefined();
  if (resume) expect(method(wire, 'thread/start')).toBeUndefined();
  expect(f.sessions).toEqual([]);
  expectExited(wire);
});

test('accepts only exact browser approvals and returns typed denials for unsupported requests', async () => {
  const f = await fixture('approvals');
  const prompts: Item[] = [];
  const decisions: Answer['decision'][] = ['approve', 'always', 'approve', 'approve', 'cancel'];
  const onApproval: TurnParams['onApproval'] = async (item) => {
    prompts.push(item);
    return { toolId: prompts.length === 3 ? 'wrong-item' : item.id, decision: decisions[prompts.length - 1] };
  };
  await expect(f.call({ onApproval })).resolves.toBe('interrupted');
  expect(prompts).toHaveLength(5);
  expect(new Set(prompts.map(({ id }) => id)).size).toBe(prompts.length);
  expect(prompts[0]).toMatchObject({ ask: 'pending', done: false, detail: expect.stringContaining(f.cwd) });
  expect(prompts[0].kind === 'tool' && JSON.parse(prompts[0].input ?? '{}')).toMatchObject({
    command: 'printf "hello\\n"',
    cwd: f.cwd,
  });
  expect(prompts[3].kind === 'tool' && JSON.parse(prompts[3].input ?? '[]')).toEqual([
    { path: `${f.cwd}/test.txt`, kind: { type: 'add' }, diff: 'hello\n' },
  ]);
  expect(f.updates.filter(({ item }) => item.kind === 'tool' && item.ask === 'pending')).toEqual([]);
  expect(f.updates.filter(({ item }) => item.kind === 'tool' && item.ask)).toMatchObject(
    ['approved', 'declined', 'declined', 'approved', 'declined'].map((ask, i) => ({
      save: true,
      item: { id: prompts[i].id, ask, done: true },
    })),
  );
  const wire = await f.wire();
  const replies = Object.fromEntries(
    wire.filter((line) => typeof line.id === 'string').map((line) => [line.id, line.result ?? line.error]),
  );
  expect(replies).toEqual({
    approve: { decision: 'accept' },
    always: { decision: 'decline' },
    'wrong-id': { decision: 'decline' },
    patch: { decision: 'accept' },
    'grant-root': { decision: 'decline' },
    'missing-patch': { decision: 'decline' },
    network: { decision: 'decline' },
    'network-amendment': { decision: 'decline' },
    'extra-permissions': { decision: 'decline' },
    stdin: { decision: 'decline' },
    'old-turn': { decision: 'decline' },
    'no-turn': { decision: 'decline' },
    permissions: { permissions: {}, scope: 'turn' },
    question: { answers: {} },
    elicitation: { action: 'decline' },
    dynamic: { success: false, contentItems: [] },
    legacy: { decision: { denied: { rejection: expect.any(String) } } },
    auth: { code: -32601, message: expect.any(String) },
    unknown: { code: -32601, message: expect.any(String) },
    cancel: { decision: 'cancel' },
  });
  expectExited(wire);
});

const questionAnswers = { theme: 'Blue', accent: 'Purple', note: 'Keep it simple' };

test('answers native Codex questions by ID and refuses bad requests and answers', async () => {
  const f = await fixture('questions');
  const prompts: Item[] = [];
  const responses: Omit<Answer, 'toolId'>[] = [
    { decision: 'approve', answers: questionAnswers },
    { decision: 'approve', answers: questionAnswers },
    { decision: 'approve', answers: { theme: 'Blue' } },
    { decision: 'approve', answers: { ...questionAnswers, extra: 'Extra' } },
    { decision: 'approve', answers: { ...questionAnswers, theme: 'Green' } },
    { decision: 'decline' },
  ];
  await expect(
    f.call({
      // Questions don't grant access, so they still work when command approval is turned off.
      access: 'full',
      async onApproval(item) {
        const index = prompts.push(item) - 1;
        return { toolId: index === 1 ? 'wrong-id' : item.id, ...responses[index] };
      },
    }),
  ).resolves.toBe('completed');
  expect(prompts).toHaveLength(responses.length);
  expect(prompts[0]).toMatchObject({
    kind: 'tool',
    ask: 'pending',
    done: false,
    questions: [
      { id: 'theme', question: 'Which color?', allowText: false, multiSelect: false, options: [{ label: 'Blue' }] },
      { id: 'accent', question: 'Which color?', allowText: true, multiSelect: false, options: [{ label: 'Red' }] },
      { id: 'note', question: 'Any details?', allowText: true, multiSelect: false, options: [] },
    ],
  });
  expect(f.updates).toMatchObject(
    prompts.map(({ id }, i) => ({
      save: true,
      item: { id, ask: i === 0 ? 'approved' : 'declined', failed: i !== 0, done: true },
    })),
  );
  const wire = await f.wire();
  const replies = wire.filter((line) => line.id !== undefined && !line.method);
  expect(replies.map(({ id, result }) => [id, result])).toEqual([
    [
      0,
      {
        answers: {
          theme: { answers: ['Blue'] },
          accent: { answers: ['None of the above', 'user_note: Purple'] },
          note: { answers: ['user_note: Keep it simple'] },
        },
      },
    ],
    ...[
      'timed',
      'secret',
      'duplicate',
      'malformed',
      'other-thread',
      'other-turn',
      'wrong-tool',
      'missing-answer',
      'unknown-answer',
      'bad-choice',
      'skip',
    ].map((id) => [id, { answers: {} }]),
  ]);
  expectExited(wire);
});

test('withdraws a Codex question and ignores a replay and a late answer', async () => {
  const f = await fixture('late-question');
  let reply!: () => void;
  const onApproval = vi.fn<TurnParams['onApproval']>(
    (item) =>
      new Promise((resolve) => {
        reply = () => resolve({ toolId: item.id, decision: 'approve', answers: questionAnswers });
      }),
  );
  await expect(f.call({ onApproval })).resolves.toBe('completed');
  expect(onApproval).toHaveBeenCalledTimes(1);
  reply();
  await Promise.resolve();
  expect(f.updates).toMatchObject([{ save: true, item: { ask: 'declined', done: true } }]);
  const wire = await f.wire();
  expect(wire.find((line) => line.id === 'card')).toBeUndefined();
  expectExited(wire);
});

test.each(['stop', 'cancel'] as const)('%s interrupts a turn waiting for a Codex question', async (action) => {
  const f = await fixture('stop-question');
  const onApproval = vi.fn<TurnParams['onApproval']>(async (item) => {
    if (action === 'stop') f.stop.abort();
    return { toolId: item.id, decision: action === 'stop' ? 'approve' : 'cancel', answers: questionAnswers };
  });
  await expect(f.call({ onApproval })).resolves.toBe('interrupted');
  expect(onApproval).toHaveBeenCalledTimes(1);
  const wire = await f.wire();
  expect(method(wire, 'turn/interrupt')?.params).toEqual({ threadId, turnId });
  expect(wire.filter((line) => line.id === 'card')).toEqual([{ id: 'card', result: { answers: {} } }]);
  expectExited(wire);
});

test('ignores an answer after Codex withdraws its approval request', async () => {
  const f = await fixture('late-approval');
  let answer: () => void = () => {
    throw new Error('Expected approval');
  };
  await expect(
    f.call({
      onApproval: (item) =>
        new Promise((resolve) => {
          answer = () => resolve({ toolId: item.id, decision: 'approve' });
        }),
    }),
  ).resolves.toBe('completed');
  answer();
  await Promise.resolve();
  expect(f.updates).toMatchObject([{ save: true, item: { ask: 'declined', done: true } }]);
  const wire = await f.wire();
  expect(wire.find((line) => line.id === 'late')).toBeUndefined();
  expectExited(wire);
});

test('stops before spawn, during initialize, and after saving the ID but before sending user input', async () => {
  const f = await fixture('boot-stop');
  f.stop.abort();
  await expect(f.call()).resolves.toBe('interrupted');
  expect(await f.wire()).toEqual([]);
  const boot = new AbortController();
  const running = f.call({ signal: boot.signal });
  await vi.waitFor(async () => expect(method(await f.wire(), 'initialize')).toBeDefined());
  boot.abort();
  await expect(running).resolves.toBe('interrupted');
  expectExited(await f.wire());
  const beforeInput = await fixture('normal');
  await expect(
    beforeInput.call({
      onSession: (id, path) => {
        beforeInput.sessions.push([id, path]);
        beforeInput.stop.abort();
      },
    }),
  ).resolves.toBe('interrupted');
  expect(beforeInput.sessions).toEqual([
    [threadId, join(beforeInput.home, `${threadId}.jsonl`)],
    [null, undefined],
  ]);
  expect(method(await beforeInput.wire(), 'turn/start')).toBeUndefined();
  expectExited(await beforeInput.wire());
});

test('a rejected first turn releases only an allocated ID with no history', async () => {
  const first = await fixture('reject-start');
  await expect(first.call()).rejects.toThrow('Turn rejected.');
  expect(first.sessions).toEqual([
    [threadId, join(first.home, `${threadId}.jsonl`)],
    [null, undefined],
  ]);
  const resumed = await fixture('reject-start');
  await expect(resumed.call({ sessionId: threadId })).rejects.toThrow('Turn rejected.');
  expect(resumed.sessions).toEqual([[threadId, undefined]]);
});

test.each(['missing', 'empty', 'saved'])('recovers a provisional ID with %s native history', async (history) => {
  const f = await fixture('normal');
  const pendingRollout = join(f.home, `${threadId}.jsonl`);
  const written = history === 'saved';
  if (history !== 'missing') await writeFile(pendingRollout, written ? 'previous turn\n' : '');
  await expect(f.call({ sessionId: threadId, pendingRollout, text: 'continue' })).resolves.toBe('completed');
  const wire = await f.wire();
  expect(method(wire, written ? 'thread/resume' : 'thread/start')).toBeDefined();
  expect(method(wire, written ? 'thread/start' : 'thread/resume')).toBeUndefined();
  expect(f.sessions[0]).toEqual(written ? [threadId, undefined] : [null, undefined]);
  expect(f.sessions.at(-1)).toEqual([threadId, undefined]);
});

test('interrupts after delayed turn ID and drops late output', async () => {
  const f = await fixture('early-stop');
  const running = f.call();
  await vi.waitFor(async () => expect(method(await f.wire(), 'turn/start')).toBeDefined());
  f.stop.abort();
  await expect(running).resolves.toBe('interrupted');
  const wire = await f.wire();
  expect(method(wire, 'turn/interrupt')?.params).toEqual({ threadId, turnId });
  expect(f.updates).toEqual([]);
  expectExited(wire);
});

test('cancels pending browser approval during Stop and never sends its late answer', async () => {
  const f = await fixture('stop-approval');
  let answer: (() => void) | undefined;
  const running = f.call({
    onApproval: (item) =>
      new Promise((resolve) => {
        answer = () => resolve({ toolId: item.id, decision: 'approve' });
      }),
  });
  await vi.waitFor(() => expect(answer).toBeDefined());
  f.stop.abort();
  answer?.();
  await expect(running).resolves.toBe('interrupted');
  const wire = await f.wire();
  expect(wire.filter((line) => line.id === 'late')).toEqual([{ id: 'late', result: { decision: 'cancel' } }]);
  expect(method(wire, 'turn/interrupt')?.params).toEqual({ threadId, turnId });
  expect(f.updates).toEqual([]);
  expectExited(wire);
});

test('accepts matching Stop confirmation during process cleanup without publishing late output', async () => {
  const f = await fixture('late-stop-confirmation');
  const running = f.call();
  await vi.waitFor(async () => expect(method(await f.wire(), 'turn/start')).toBeDefined());
  f.stop.abort();
  await expect(running).resolves.toBe('interrupted');
  const wire = await f.wire();
  expect(method(wire, 'turn/interrupt')?.params).toEqual({ threadId, turnId });
  expect(f.updates).toEqual([]);
  expectExited(wire);
});

test('reaps an unresponsive App Server without reporting its turn as stopped', async () => {
  const f = await fixture('stubborn');
  const running = f.call();
  await vi.waitFor(async () => expect(method(await f.wire(), 'turn/start')).toBeDefined());
  f.stop.abort();
  await expect(running).rejects.toThrow(CodexTeardownError);
  const wire = await f.wire();
  expect(method(wire, 'turn/interrupt')).toBeUndefined();
  expectExited(wire);
}, 4_000);

test.each([
  ['eof', 'closed its output'],
  ['bad-json', 'Could not process a Codex event'],
  ['failed', 'provider said no'],
])('fails and reaps the child after %s', async (scenario, error) => {
  const f = await fixture(scenario);
  await expect(f.call()).rejects.toThrow(error);
  expectExited(await f.wire());
});

test('resolves a relative native Codex home from the server, not the checkout', async () => {
  const f = await fixture('normal');
  vi.stubEnv('CODEX_HOME', relative(process.cwd(), f.home));
  await expect(f.call()).resolves.toBe('completed');
  expect((await f.wire())[0].env?.CODEX_HOME).toBe(f.home);
});

test('finds the first executable Codex on the absolute PATH', async () => {
  const f = await fixture('normal');
  const bin = join(f.cwd, 'bin');
  await mkdir(bin);
  await mkdir(join(f.cwd, 'codex'));
  await writeFile(join(f.home, 'codex'), 'not executable');
  await symlink(binary, join(bin, 'codex'));
  vi.stubEnv('PATH', ['.', '', f.cwd, f.home].join(delimiter));
  await expect(findCodex()).resolves.toBeUndefined();
  vi.stubEnv('PATH', [process.env.PATH, bin].join(delimiter));
  await expect(findCodex()).resolves.toBe(join(bin, 'codex'));
});

test('reports a missing CLI before a prompt can run', async () => {
  const missingCli = await fixture('normal', '/no/such/codex-binary');
  await expect(missingCli.call()).rejects.toThrow('Could not launch Codex');
  expect(await missingCli.wire()).toEqual([]);
});
