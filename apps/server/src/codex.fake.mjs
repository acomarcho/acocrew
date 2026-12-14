#!/usr/bin/env node
// A local child speaking the Codex 0.160.0 stdio protocol. No model or network calls.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// Without a scenario file (a server asking for models or skills), it plays the normal one and keeps no record.
const recorded = existsSync('scenario');
const scenario = recorded ? readFileSync('scenario', 'utf8') : 'normal';
// What Codex 0.160.0 listed on a real machine (see the fixtures folder). Models come 5 to a page.
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const models = fixture('codex-models.json');
const skills = fixture('codex-skills.json');
const cwd = process.cwd();
const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
const threadId = '019fed00-0000-7000-8000-000000000001';
const turnId = '019fed00-0000-7000-8000-000000000002';
const agent = {
  type: 'agentMessage',
  id: 'message-1',
  text: 'Hi there!',
  phase: 'final_answer',
  delivery: null,
  questions: [],
};
const command = {
  type: 'commandExecution',
  id: 'command-1',
  command: 'printf "hello\\n"',
  cwd,
  commandActions: [],
  status: 'inProgress',
};
const patch = {
  type: 'fileChange',
  id: 'patch-1',
  changes: [{ path: `${cwd}/test.txt`, kind: { type: 'add' }, diff: 'hello\n' }],
  status: 'inProgress',
};
const itemEvent = (item, done = false) => ({ item, [done ? 'completedAtMs' : 'startedAtMs']: done ? 2 : 1 });
const turn = (status, items = [], error = null) => ({ id: turnId, status, items, error });
const event = (method, params) => ({ method, params: { threadId, turnId, ...params } });
const record = (entry) => recorded && appendFileSync('wire.jsonl', `${JSON.stringify(entry)}\n`);
const send = (...lines) => process.stdout.write(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
const response = (id, result = {}) => ({ id, result });
const complete = (status, items, error) => ({
  method: 'turn/completed',
  params: { threadId, turn: turn(status, items, error) },
});
const tokens = (totalTokens) => ({ totalTokens, inputTokens: totalTokens, cachedInputTokens: 0, outputTokens: 0 });
const usage = (used) =>
  event('thread/tokenUsage/updated', {
    tokenUsage: { total: tokens(used), last: tokens(used), modelContextWindow: 258_400 },
  });

record({
  pid: process.pid,
  argv: process.argv.slice(2),
  env: {
    HOME: process.env.HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    PATH: process.env.PATH,
    testProviderKey: process.env.CODEX_FAKE_PROVIDER_KEY === 'sentinel',
    testProxy: process.env.HTTPS_PROXY === 'https://example.invalid',
  },
});
const input = createInterface({ input: process.stdin });
if (scenario === 'stubborn' || scenario === 'eof') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 10_000);
}
if (scenario === 'boot-stop') setInterval(() => {}, 10_000);

const commandMethod = 'item/commandExecution/requestApproval';
const fileMethod = 'item/fileChange/requestApproval';
const commandRequest = {
  itemId: command.id,
  startedAtMs: 1,
  command: command.command,
  cwd,
  kind: 'command',
  environmentId: 'local',
};
const patchRequest = { itemId: patch.id, startedAtMs: 1 };
const sequence = [
  ['approve', commandMethod, commandRequest],
  ['always', commandMethod, { ...commandRequest, approvalId: 'another-approval' }],
  ['wrong-id', commandMethod, commandRequest],
  ['patch', fileMethod, patchRequest],
  ['grant-root', fileMethod, { ...patchRequest, grantRoot: cwd }],
  ['missing-patch', fileMethod, { ...patchRequest, itemId: 'missing' }],
  ['network', commandMethod, { ...commandRequest, networkApprovalContext: { host: 'example.com', protocol: 'https' } }],
  [
    'network-amendment',
    commandMethod,
    { ...commandRequest, proposedNetworkPolicyAmendments: [{ host: 'example.com', action: 'allow' }] },
  ],
  ['extra-permissions', commandMethod, { ...commandRequest, additionalPermissions: { network: { enabled: true } } }],
  ['stdin', commandMethod, { ...commandRequest, kind: 'writeStdin' }],
  ['old-turn', commandMethod, { ...commandRequest, turnId: 'old-turn' }],
  ['no-turn', commandMethod, { ...commandRequest, turnId: null }],
  [
    'permissions',
    'item/permissions/requestApproval',
    { itemId: 'p', startedAtMs: 1, permissions: { network: { enabled: true } } },
  ],
  ['question', 'item/tool/requestUserInput', { itemId: 'q', isBlocking: true, questions: [] }],
  [
    'elicitation',
    'mcpServer/elicitation/request',
    {
      serverName: 'example',
      request: { mode: 'url', message: 'Sign in', url: 'https://example.com', elicitationId: 'e' },
    },
  ],
  ['dynamic', 'item/tool/call', { callId: 't', tool: 'example', arguments: {} }],
  [
    'legacy',
    'execCommandApproval',
    { conversationId: threadId, callId: command.id, command: ['printf', 'hi'], cwd, parsedCmd: [] },
  ],
  ['auth', 'account/chatgptAuthTokens/refresh', { reason: 'unauthorized' }],
  ['unknown', 'new/unknownRequest', {}],
  ['cancel', commandMethod, commandRequest],
];
let step = 0;
function askNext() {
  const next = sequence[step++];
  if (!next) return send(complete('interrupted'));
  const [id, method, params] = next;
  send({ id, ...event(method, params) });
}

input.on('line', (line) => {
  const msg = JSON.parse(line);
  record(msg);
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      if (scenario !== 'boot-stop')
        send(
          response(id, {
            userAgent: 'acocrew/0.160.0',
            codexHome,
            platformFamily: 'unix',
            platformOs: 'linux',
          }),
        );
      return;
    case 'initialized':
      return;
    case 'config/read': {
      const config = {};
      for (const raw of process.argv.slice(6).filter((arg) => arg !== '-c')) {
        const [key, field] = raw.slice(0, raw.indexOf('=')).split('.');
        const value = JSON.parse(raw.slice(raw.indexOf('=') + 1));
        if (field) (config[key] ??= {})[field] = value;
        else config[key] = value;
      }
      if (scenario === 'mcp-config') config.mcp_servers = { personal: { command: '/bin/false' } };
      if (scenario === 'hooks-config') config.features.hooks = true;
      if (scenario === 'shell-config') config.shell_environment_policy.include_only = [];
      return send(response(id, { config, origins: {} }));
    }
    case 'model/list': {
      const from = Number(params.cursor ?? 0);
      const next = from + 5 < models.length ? String(from + 5) : null;
      return send(response(id, { data: models.slice(from, from + 5), nextCursor: next }));
    }
    case 'skills/list':
      return send(response(id, { data: skills.data.map((entry) => ({ ...entry, cwd: params.cwds[0] })) }));
    case 'thread/compact/start': {
      // As recorded: an empty reply, then a turn that is only known from its `turn/started` event.
      const compaction = { type: 'contextCompaction', id: 'compaction-1' };
      return send(
        response(id),
        { method: 'turn/started', params: { threadId, turn: turn('inProgress') } },
        event('item/started', itemEvent(compaction)),
        usage(4_790),
        event('item/completed', itemEvent(compaction, true)),
        { method: 'warning', params: { threadId, message: 'Heads up: Long threads and multiple compactions...' } },
        complete('completed'),
      );
    }
    case 'thread/start':
    case 'thread/resume': {
      if (scenario === 'resume-error') return send({ id, error: { code: -32600, message: 'no rollout found' } });
      const modelProvider = 'local-proxy';
      const model = params.model ?? 'proxy-default';
      const sandbox =
        params.sandbox === 'read-only'
          ? { type: 'readOnly', networkAccess: scenario === 'wrong-sandbox' }
          : { type: 'dangerFullAccess' };
      const thread = {
        id: scenario === 'wrong-id' ? '019fed00-0000-7000-8000-000000000003' : threadId,
        sessionId: threadId,
        cliVersion: '0.160.0',
        source: 'vscode',
        createdAt: 1,
        updatedAt: 1,
        preview: '',
        projectId: null,
        path: join(codexHome, `${threadId}.jsonl`),
        modelProvider,
        model,
        cwd,
        ephemeral: false,
        turns: [],
        status: { type: 'idle' },
      };
      return send(
        response(id, {
          thread,
          modelProvider,
          model,
          cwd,
          sandbox,
          approvalPolicy: params.approvalPolicy,
          approvalsReviewer: 'user',
        }),
      );
    }
    case 'turn/steer':
      if (scenario === 'reject-steer')
        return send(complete('completed'), { id, error: { code: -32600, message: 'No active turn.' } });
      if (++step === 3) return send(complete('completed'), response(id, { turnId }));
      return send(response(id, { turnId }));
    case 'turn/start': {
      if (scenario === 'stubborn') return;
      if (scenario === 'reject-start') return send({ id, error: { code: -32602, message: 'Turn rejected.' } });
      // App Server writes native history after it accepts the first input, not at thread/start.
      appendFileSync(join(codexHome, `${threadId}.jsonl`), 'turn\n');
      const ack = response(id, { turn: turn('inProgress') });
      if ((scenario === 'steer' || scenario === 'reject-steer') && params.input[0].text === 'working')
        return send(ack, event('item/started', itemEvent(command)));
      if (scenario === 'late-stop-confirmation') return send(ack);
      if (scenario === 'early-stop') return void setTimeout(() => send(ack), 150);
      if (scenario === 'late-approval' || scenario === 'stop-approval') {
        send(ack, { id: 'late', ...event(commandMethod, commandRequest) });
        if (scenario === 'late-approval')
          send(event('serverRequest/resolved', { requestId: 'late' }), complete('completed'));
        return;
      }
      if (scenario === 'eof') {
        send(ack);
        process.stdout.end();
        return;
      }
      if (scenario === 'bad-json') return process.stdout.write('not json\n');
      if (scenario === 'failed')
        return send(
          ack,
          event('error', { error: { message: 'provider said no' }, willRetry: false }),
          complete('failed'),
        );
      if (scenario === 'approvals') {
        send(event('item/started', itemEvent(patch)));
        send({ id: 'approve', ...event(commandMethod, commandRequest) }, ack);
        step++;
        return;
      }
      if (scenario === 'late-output') {
        send(ack, complete('completed'));
        const extra = JSON.stringify(event('item/agentMessage/delta', { itemId: agent.id, delta: 'x'.repeat(4_096) }));
        process.stdout.write(`${extra}\n`.repeat(512), () => record({ flushed: true }));
        return;
      }
      const finished = { ...command, status: 'completed', aggregatedOutput: 'hello\n', exitCode: 0 };
      const failedPatch = { ...patch, status: 'failed' };
      return send(
        event('item/agentMessage/delta', { itemId: agent.id, delta: 'not this thread', threadId: 'old-thread' }),
        event('item/agentMessage/delta', { itemId: agent.id, delta: 'Hi' }),
        ack,
        event('item/started', itemEvent({ ...agent, text: '' })),
        event('item/started', itemEvent(command)),
        event('item/commandExecution/outputDelta', { itemId: command.id, delta: 'hello\n' }),
        event('item/completed', itemEvent(finished, true)),
        event('item/agentMessage/delta', { itemId: agent.id, delta: ' there' }),
        event('item/completed', itemEvent(agent, true)),
        event('item/agentMessage/delta', { itemId: agent.id, delta: 'not another turn', turnId: 'old-turn' }),
        event('item/completed', itemEvent(failedPatch, true)),
        usage(14_428),
        complete('completed', [agent]),
        event('item/agentMessage/delta', { itemId: agent.id, delta: 'not after completion' }),
      );
    }
    case 'turn/interrupt':
      if (scenario === 'late-stop-confirmation') {
        input.once('close', () =>
          send(
            event('item/agentMessage/delta', { itemId: agent.id, delta: 'not after stop' }),
            complete('interrupted'),
          ),
        );
        return send(response(id));
      }
      return send(
        response(id),
        event('item/agentMessage/delta', { itemId: agent.id, delta: 'not after stop' }),
        complete('interrupted'),
      );
    default:
      if (scenario === 'approvals' && id === sequence[step - 1]?.[0]) askNext();
  }
});
