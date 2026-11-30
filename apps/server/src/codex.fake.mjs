#!/usr/bin/env node
// A local child speaking the Codex 0.160.0 stdio protocol. No model or network calls.
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const scenario = readFileSync('scenario', 'utf8');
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
const record = (entry) => appendFileSync('wire.jsonl', `${JSON.stringify(entry)}\n`);
const send = (...lines) => process.stdout.write(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
const response = (id, result = {}) => ({ id, result });
const complete = (status, items, error) => ({
  method: 'turn/completed',
  params: { threadId, turn: turn(status, items, error) },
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
const questionMethod = 'item/tool/requestUserInput';
const questionRequest = {
  itemId: 'q',
  isBlocking: false,
  autoResolutionMs: null,
  questions: [
    {
      id: 'theme',
      header: 'Color',
      question: 'Which color?',
      options: [{ label: 'Blue', description: 'A cool color' }],
    },
    {
      id: 'accent',
      header: 'Accent',
      question: 'Which color?',
      isOther: true,
      options: [{ label: 'Red', description: '' }],
    },
    { id: 'note', header: 'Note', question: 'Any details?', options: null },
  ],
};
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
const questionSequence = [
  [0, questionRequest],
  ['timed', { ...questionRequest, autoResolutionMs: 1000 }],
  ['secret', { ...questionRequest, questions: [{ ...questionRequest.questions[2], isSecret: true }] }],
  ['duplicate', { ...questionRequest, questions: [questionRequest.questions[0], questionRequest.questions[0]] }],
  ['malformed', { ...questionRequest, questions: [{ ...questionRequest.questions[0], options: ['Blue'] }] }],
  ['other-thread', { ...questionRequest, threadId: 'old-thread' }],
  ['other-turn', { ...questionRequest, turnId: 'old-turn' }],
  ['wrong-tool', questionRequest],
  ['missing-answer', questionRequest],
  ['unknown-answer', questionRequest],
  ['bad-choice', questionRequest],
  ['skip', questionRequest],
].map(([id, params]) => [id, questionMethod, params]);
const reverseRequests = scenario === 'questions' ? questionSequence : sequence;
let step = 0;
function askNext() {
  const next = reverseRequests[step++];
  if (!next) return send(complete(scenario === 'questions' ? 'completed' : 'interrupted'));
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
    case 'model/list':
      return send(
        response(id, {
          data: [
            { model: 'proxy-default', isDefault: true, defaultReasoningEffort: 'medium' },
            { model: 'legacy-model', defaultReasoningEffort: 'low' },
          ],
          nextCursor: null,
        }),
      );
    case 'skills/list':
      return send(
        response(id, {
          data: [
            {
              cwd: params.cwds[0],
              skills: [
                {
                  name: 'fixture-skill',
                  path: join(params.cwds[0], '.agents', 'skills', 'fixture-skill', 'SKILL.md'),
                  enabled: true,
                },
              ],
            },
          ],
        }),
      );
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
    case 'thread/compact/start': {
      const ack = response(id);
      const started = event('turn/started', { turn: turn('inProgress') });
      const wrongTurn = event('turn/completed', { turn: { ...turn('failed'), id: 'old-turn' } });
      if (scenario === 'compact-stop') return void setTimeout(() => send(ack, wrongTurn, started), 150);
      // The empty acknowledgment can arrive after notification lines in the same read.
      return send(wrongTurn, started, complete('completed'), ack);
    }
    case 'review/start': {
      appendFileSync(join(codexHome, `${threadId}.jsonl`), 'review\n');
      const ack = response(id, { turn: turn('inProgress'), reviewThreadId: threadId });
      const started = event('turn/started', { turn: { ...turn('inProgress'), id: 'internal-review-turn' } });
      if (scenario === 'review-stop') {
        send(ack);
        return void setTimeout(() => send(started), 150);
      }
      const result = { ...agent, text: 'No review findings.' };
      const exitReview = { type: 'exitedReviewMode', id: 'review-1', review: result.text };
      return send(
        started,
        event('turn/completed', { turn: { ...turn('failed'), id: 'internal-review-turn' } }),
        event('item/completed', itemEvent(exitReview, true)),
        ...(scenario === 'review-result-fallback' ? [] : [event('item/completed', itemEvent(result, true))]),
        complete('completed'),
        ack,
      );
    }
    case 'turn/start': {
      if (scenario === 'stubborn') return;
      if (scenario === 'reject-start') return send({ id, error: { code: -32602, message: 'Turn rejected.' } });
      // App Server writes native history after it accepts the first input, not at thread/start.
      appendFileSync(join(codexHome, `${threadId}.jsonl`), 'turn\n');
      const ack = response(id, { turn: turn('inProgress') });
      if (scenario === 'attachments') {
        const content = params.input.map((part) => {
          if (part.type !== 'localImage') return part;
          readFileSync(part.path); // The child reads paths directly; they need not be in its cwd.
          return { ...part, detail: null };
        });
        const user = { type: 'userMessage', id: 'user-1', content };
        return send(ack, event('item/completed', itemEvent(user, true)), complete('completed', [user]));
      }
      if (scenario === 'late-stop-confirmation') return send(ack);
      if (scenario === 'early-stop') return void setTimeout(() => send(ack), 150);
      if (scenario === 'questions') {
        askNext();
        return send(ack);
      }
      if (scenario === 'late-question' || scenario === 'stop-question' || scenario === 'question-card') {
        const question = { id: 'card', ...event(questionMethod, questionRequest) };
        send(ack, question);
        if (scenario === 'late-question') {
          send(event('serverRequest/resolved', { requestId: 'card' }), question, complete('completed'));
        }
        return;
      }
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
      if (scenario === 'context-plan') {
        const breakdown = (inputTokens, outputTokens) => ({
          inputTokens,
          outputTokens,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: inputTokens + outputTokens,
        });
        const usage = (last, modelContextWindow, routing = {}) =>
          event('thread/tokenUsage/updated', {
            tokenUsage: { last, total: breakdown(480_000, 20_000), modelContextWindow },
            ...routing,
          });
        const plan = (steps, routing = {}) =>
          event('turn/plan/updated', { explanation: null, plan: steps, ...routing });
        const inspect = { step: 'Inspect the code', status: 'pending' };
        const verify = { step: 'Verify the change', status: 'pending' };
        return send(
          usage(breakdown(23_000, 1_000), 272_000),
          plan([inspect, verify]),
          ack,
          usage(breakdown(88_000, 500), 272_000, { threadId: 'old-thread' }),
          plan([], { turnId: 'old-turn' }),
          usage({ totalTokens: -1 }, 272_000),
          plan([{ ...inspect, status: 'unexpected' }]),
          usage(breakdown(0, 0), null),
          plan([]),
          usage(breakdown(8_400, 600), 272_000),
          plan([
            { ...inspect, status: 'completed' },
            { ...verify, status: 'inProgress' },
          ]),
          complete('completed'),
          usage(breakdown(90_000, 1_000), 272_000),
          plan([]),
        );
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
        complete('completed', [agent]),
        event('item/agentMessage/delta', { itemId: agent.id, delta: 'not after completion' }),
      );
    }
    case 'turn/interrupt':
      if (scenario === 'review-stop' && params.turnId !== 'internal-review-turn') {
        return send({ id, error: { code: -32600, message: 'Wrong active review turn ID.' } });
      }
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
      if ((scenario === 'approvals' || scenario === 'questions') && id === reverseRequests[step - 1]?.[0]) askNext();
      if (scenario === 'question-card' && id === 'card') send(complete('completed'));
  }
});
