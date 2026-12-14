import { EFFORTS, type Access, type Answer, type Command, type Item, type Model } from '@acocrew/shared';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { remember } from './remember.ts';
import { nextAt } from './translate.ts';

// Stands for Codex's own default model: in threads from before models could be picked, and in MCP starts that
// leave the model out.
export const CODEX_DEFAULT_MODEL = 'codex-default';
type CodexInput = { text: string; images: string[] };

function userInput({ text, images }: CodexInput) {
  return [
    ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
    ...images.map((url) => ({ type: 'image', url })),
  ];
}

export type CodexTurn = (params: {
  cwd: string;
  sessionId: string | null;
  pendingRollout?: string | null;
  // `/compact` alone asks Codex to summarize the conversation instead of starting a turn with it.
  text: string;
  // Attached images, as data URLs.
  images: string[];
  model: string;
  effort: string;
  // A faster service tier of the model, or null for standard speed.
  serviceTier: string | null;
  access: Access;
  signal: AbortSignal;
  onSteerReady?: (steer: (input: CodexInput) => Promise<void>) => void;
  onSession: (id: string | null, pendingRollout?: string) => void;
  onItem: (item: Item, save: boolean) => void;
  onApproval: (item: Item) => Promise<Answer | null>;
  // How many tokens the conversation takes up now, and how many the model keeps in view.
  onUsage: (used: number, window: number | null) => void;
}) => Promise<'completed' | 'interrupted'>;
// Everything acocrew asks of Codex: turns, and what a thread can pick (models) and run (`/compact` and skills).
export type Codex = { turn: CodexTurn; models(): Promise<Model[]>; commands(folder: string): Promise<Command[]> };

type Obj = Record<string, unknown>;
type RpcId = string | number;
type Tool = Extract<Item, { kind: 'tool' }>;
type Message = Extract<Item, { kind: 'message' }>;
export class CodexTeardownError extends Error {}

type Outcome = Awaited<ReturnType<CodexTurn>> | Error;
const obj = (value: unknown): Obj =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {};
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const list = (value: unknown) => (Array.isArray(value) ? value.map(obj) : []);
const rpcId = (value: unknown): value is RpcId => typeof value === 'string' || typeof value === 'number';
const err = (value: unknown) => (value instanceof Error ? value : new Error(String(value)));
const MAX_TOOL_TEXT = 20_000;
const BOOT_MS = 30_000;
const STOP_MS = 1_000;
// Relative and empty PATH entries would resolve inside a thread's checkout.
const codexPath = () => (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);

export async function findCodex() {
  for (const dir of codexPath()) {
    const binary = join(dir, 'codex');
    const entry = await stat(binary).catch(() => null);
    if (
      entry?.isFile() &&
      (await access(binary, constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      return binary;
  }
}

// Provider credentials belong to App Server, not to model-run shells. Local hooks and MCP tools
// bypass acocrew's approval flow, so keep them off without overriding login, model, or routing.
const shellVars = ['PATH', 'SHELL', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE'];
const toolSettings = {
  web_search: 'disabled',
  'features.apps': false,
  'features.plugins': false,
  'features.hooks': false,
  'features.remote_plugin': false,
  'shell_environment_policy.include_only': shellVars,
};
const toolArgs = Object.entries(toolSettings).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]);

function checkTools(config: Obj) {
  for (const [key, expected] of Object.entries(toolSettings)) {
    const value = key.split('.').reduce<unknown>((node, part) => obj(node)[part], config);
    if (JSON.stringify(value) !== JSON.stringify(expected)) {
      throw new Error(`Codex did not apply the required tool setting ${key}; no prompt was sent.`);
    }
  }
}

const commandApproval = 'item/commandExecution/requestApproval';
const fileApproval = 'item/fileChange/requestApproval';
const isApproval = (method: string) => method === commandApproval || method === fileApproval;

function refusal(method: string): Obj | undefined {
  switch (method) {
    case commandApproval:
    case fileApproval:
      return { decision: 'decline' };
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { decision: { denied: { rejection: 'This approval method is not supported.' } } };
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput':
      return { answers: {} };
    case 'mcpServer/elicitation/request':
      return { action: 'decline' };
    case 'item/tool/call':
      return { success: false, contentItems: [] };
  }
}

// The answer that says no to a request Codex sent us.
function refused(id: RpcId, method: string) {
  const result = refusal(method);
  return result
    ? { id, result }
    : { id, error: { code: -32601, message: 'This Codex server request is not supported.' } };
}

// One App Server child in `folder`, spoken to in JSON-RPC over stdio. Turns and the lists of models and skills all
// go through here. `hear` gets every message that is not the reply to one of our requests, `fail` why the child
// can no longer be talked to. After `end`, requests are refused and nothing is sent, but messages are still heard.
function openAppServer(binary: string, folder: string, hear: (message: Obj) => void, fail: (error: Error) => void) {
  const group = process.platform !== 'win32';
  // Full access must not cause App Server to trust and load settings from the checkout.
  const trust = `projects={${JSON.stringify(folder)}={trust_level="untrusted"}}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: codexPath().join(delimiter) };
  if (env.CODEX_HOME) env.CODEX_HOME = resolve(env.CODEX_HOME);
  const child = spawn(binary, ['app-server', '--stdio', '-c', trust, ...toolArgs], {
    cwd: folder,
    env,
    detached: group,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = new Map<
    RpcId,
    { method: string; resolve: (response: Obj) => void; reject: (error: Error) => void }
  >();
  let stderr = '';
  let serial = 0;
  let ended = false;
  let closed = false;
  const exited = new Promise<void>((resolve) =>
    child.once('close', () => {
      closed = true;
      resolve();
    }),
  );

  function end() {
    ended = true;
    for (const waiter of waiters.values()) waiter.reject(new Error('Codex is no longer connected.'));
    waiters.clear();
  }
  function send(message: Obj) {
    if (!ended) child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  function request(method: string, params: Obj) {
    if (ended) return Promise.reject(new Error('Codex is no longer connected.'));
    const id = ++serial;
    return new Promise<Obj>((resolve, reject) => {
      waiters.set(id, { method, resolve, reject });
      send({ id, method, params });
    });
  }

  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4_000);
  });
  child.on('error', (error) => fail(new Error(`Could not launch Codex: ${error.message}`)));
  child.stdin.on('error', (error) => fail(new Error(`Lost Codex's input: ${error.message}`)));
  child.stdout.on('error', (error) => fail(new Error(`Lost Codex's output: ${error.message}`)));
  child.once('close', (code, sig) =>
    fail(
      new Error(
        `Codex closed before it was done (${sig ?? code ?? 'no exit status'}).${stderr.trim() ? `\n${stderr.trim()}` : ''}`,
      ),
    ),
  );
  lines.on('line', (line: string) => {
    if (!line.trim()) return;
    try {
      const message = obj(JSON.parse(line));
      const { id } = message;
      if (str(message.method) || !rpcId(id)) return hear(message);
      const waiter = waiters.get(id);
      if (!waiter) return;
      waiters.delete(id);
      if (message.error)
        waiter.reject(new Error(`Codex ${waiter.method}: ${str(obj(message.error).message) || 'request failed'}`));
      else waiter.resolve(obj(message.result));
    } catch (error) {
      fail(new Error(`Could not process a Codex event: ${err(error).message}`));
    }
  });
  lines.on('close', () => {
    // Let the final line and a reply in the same read finish routing first. The child can close stdout without
    // actually exiting, so waiting only for its exit could leave a caller stuck forever.
    queueMicrotask(() => {
      if (!closed) fail(new Error('Codex closed its output before it was done.'));
    });
  });

  // Ends the conversation and stops the child. Resolves to whether it really exited.
  async function close() {
    end();
    child.stdin.end();
    // Give the protocol a chance to wind down, then kill only this child's own process group. Waiting here keeps
    // the next turn (or worktree deletion) from racing App Server. Codex commands can have their own groups.
    const waitForExit = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        void exited.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (group && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    await waitForExit(150);
    if (!closed) {
      kill('SIGTERM');
      await waitForExit(250);
    }
    if (!closed) {
      kill('SIGKILL');
      await waitForExit(500);
    }
    if (!closed) {
      // A descendant could still hold a pipe open after the child exited. These pipes belong to this child only.
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      await waitForExit(100);
    }
    lines.close();
    return closed;
  }

  return { request, send, end, close };
}
type AppServer = ReturnType<typeof openAppServer>;

async function initialize({ request, send }: AppServer) {
  await request('initialize', {
    clientInfo: { name: 'acocrew', version: '0.1.0' },
    // 0.160 strips additionalPermissions from command approval requests unless the client opts in.
    capabilities: { experimentalApi: true },
  });
  send({ method: 'initialized' });
}

function describeTool(item: Obj): Pick<Tool, 'name' | 'detail' | 'input'> | undefined {
  switch (item.type) {
    case 'commandExecution':
      return {
        name: 'Command',
        detail: str(item.command),
        input: JSON.stringify({ command: item.command, cwd: item.cwd }),
      };
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      return {
        name: 'File changes',
        detail: changes.map((change) => str(obj(change).path)).join(', '),
        input: JSON.stringify(changes, null, 2),
      };
    }
    case 'webSearch':
      return { name: 'Web search', detail: str(item.query) };
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return {
        name: 'Tool',
        detail: [item.server, item.tool].filter((part) => typeof part === 'string').join('/'),
        input: JSON.stringify(item.arguments),
      };
    case 'collabAgentToolCall':
      return { name: 'Agent', detail: str(item.tool), input: str(item.prompt) };
  }
}

function approvalDetails(method: string, params: Obj, patch: Obj | undefined) {
  if (method === commandApproval) {
    const { kind, command, cwd, networkApprovalContext, proposedNetworkPolicyAmendments, additionalPermissions } =
      params;
    // Stdin writes and requests for any extra permissions are not ordinary command approvals.
    if (
      (kind !== undefined && kind !== 'command') ||
      networkApprovalContext != null ||
      additionalPermissions != null ||
      (proposedNetworkPolicyAmendments != null &&
        (!Array.isArray(proposedNetworkPolicyAmendments) || proposedNetworkPolicyAmendments.length > 0)) ||
      !str(command) ||
      !str(cwd) ||
      (params.environmentId != null && params.environmentId !== 'local') ||
      (params.availableDecisions != null &&
        (!Array.isArray(params.availableDecisions) || !params.availableDecisions.includes('accept')))
    )
      return;
    return {
      name: 'a shell command',
      detail: `${str(command)}\nWorking directory: ${str(cwd)}`,
      input: JSON.stringify(
        { command, cwd, reason: params.reason, approval: 'Codex can run this command outside its sandbox.' },
        null,
        2,
      ),
    };
  }
  // The verified file item is emitted in item/started before Codex requests approval. The reverse request
  // only contains its ID. Never approve an unseen patch or a request to grant access to a whole directory.
  if (
    params.grantRoot != null ||
    !patch ||
    !Array.isArray(patch.changes) ||
    !patch.changes.length ||
    !patch.changes.every(
      (value) => str(obj(value).path) && str(obj(obj(value).kind).type) && typeof obj(value).diff === 'string',
    )
  )
    return;
  const details = describeTool(patch)!;
  return { ...details, name: 'a file patch' };
}

// An unreadable rollout is not proof it is missing. Keep the ID rather than splitting native history.
function hasRollout(path: string) {
  return stat(path).then(
    (entry) => !entry.isFile() || entry.size > 0,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
}

// Start a new stdio child for each turn. Keep the rollout path until the new native ID is established.
export function createCodexTurn(binary: string): CodexTurn {
  return async ({
    cwd,
    sessionId,
    pendingRollout,
    text,
    images,
    model,
    effort,
    serviceTier,
    access,
    signal,
    onSteerReady,
    onSession,
    onItem,
    onApproval,
    onUsage,
  }) => {
    if (signal.aborted) return 'interrupted';
    // After a crash only provisional IDs can be discarded, and only if Codex never wrote their history.
    if (pendingRollout && !(await hasRollout(pendingRollout))) {
      sessionId = null;
      onSession(null);
    }
    if (signal.aborted) return 'interrupted';
    const folder = await realpath(cwd);
    if (signal.aborted) return 'interrupted';

    const server = openAppServer(binary, folder, hear, finish);
    const { request, send } = server;
    const answers = new Map<RpcId, Tool>();
    const items = new Map<string, Message | Tool>();
    const finalized = new Set<string>();
    const patches = new Map<string, Obj>();
    const early: Obj[] = [];
    let turnError = '';
    let threadId: string | undefined;
    let newRollout: string | undefined;
    let turnId: string | undefined;
    const compact = text === COMPACT && !images.length;
    const steering = new Set<Promise<Obj>>();
    let sentTurn = false;
    let turnSettled = false;
    let stopped = false;
    let terminal = false;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let settle!: (outcome: Outcome) => void;
    const result = new Promise<Outcome>((resolve) => {
      settle = resolve;
    });

    function finish(outcome: Outcome) {
      if (terminal) return;
      terminal = true;
      clearTimeout(bootTimer);
      clearTimeout(stopTimer);
      settle(stopped ? 'interrupted' : outcome);
      if (!steering.size || outcome !== 'completed') server.end();
      answers.clear();
    }

    const stop = () => {
      if (stopped || terminal) return;
      stopped = true;
      if (!sentTurn) return finish('interrupted');
      stopTimer = setTimeout(() => finish('interrupted'), STOP_MS);
      for (const id of answers.keys()) send({ id, result: { decision: 'cancel' } });
      answers.clear();
      interrupt();
    };

    function interrupt() {
      if (threadId && turnId) {
        // The reply only acknowledges the request. Keep waiting for the terminal event or the stop deadline.
        void request('turn/interrupt', { threadId, turnId }).catch(() => {});
      }
    }

    // The turn is known by its ID from here on. Events that came before it are handled now.
    function adopt(id: string) {
      if (turnId || !id) return;
      turnId = id;
      clearTimeout(bootTimer);
      if (stopped) interrupt();
      for (const message of early.splice(0)) hear(message);
      if (compact || stopped || terminal) return;
      onSteerReady?.(async (input) => {
        if (terminal || stopped) throw new Error('The Codex turn ended.');
        const pending = request('turn/steer', { threadId, expectedTurnId: id, input: userInput(input) });
        steering.add(pending);
        try {
          if ((await pending).turnId !== id) throw new Error('Codex returned a different turn.');
        } finally {
          steering.delete(pending);
        }
      });
    }

    async function approve(id: RpcId, method: string, params: Obj) {
      const itemId = str(params.itemId);
      const patch = patches.get(itemId);
      const details =
        access === 'ask' && !stopped && itemId && !finalized.has(itemId)
          ? approvalDetails(method, params, patch)
          : undefined;
      if (!details || (details.input?.length ?? 0) > MAX_TOOL_TEXT || details.detail.length > MAX_TOOL_TEXT)
        return send(refused(id, method));
      if (answers.has(id)) return;
      const item: Tool = {
        id: randomUUID(),
        at: nextAt(),
        kind: 'tool',
        ...details,
        done: false,
        failed: false,
        ask: 'pending',
      };
      answers.set(id, item);
      const answer = await onApproval(item).catch(() => null);
      if (terminal || stopped || !answers.delete(id)) return;
      const stillExact = !finalized.has(itemId) && (method !== fileApproval || patches.get(itemId) === patch);
      const decision =
        answer?.toolId === item.id && answer.decision === 'approve' && stillExact
          ? 'accept'
          : answer?.toolId === item.id && answer.decision === 'cancel'
            ? 'cancel'
            : 'decline';
      send({ id, result: { decision } });
      closeApproval(item, decision === 'accept');
    }

    function closeApproval(item: Tool, approved: boolean) {
      onItem(
        { ...item, ask: approved ? 'approved' : 'declined', done: true, failed: !approved, endAt: nextAt() },
        true,
      );
    }

    function emitItem(raw: Obj, done: boolean) {
      const itemId = str(raw.id);
      if (!itemId || finalized.has(itemId)) return;
      const prior = items.get(itemId);
      const base = { id: prior?.id ?? randomUUID(), at: prior?.at ?? nextAt() };
      if (raw.type === 'contextCompaction') {
        if (!done) return;
        finalized.add(itemId);
        onItem({ ...base, kind: 'notice', text: 'Codex summarized the earlier conversation.' }, true);
        return;
      }
      if (raw.type === 'agentMessage') {
        if (!done || typeof raw.text !== 'string') return;
        const item: Message = { ...base, kind: 'message', by: 'codex', text: raw.text };
        items.set(itemId, item);
        finalized.add(itemId);
        onItem(item, true);
        return;
      }
      const details = describeTool(raw);
      if (!details) return;
      if (raw.type === 'fileChange' && !done) patches.set(itemId, raw);
      const item: Tool = {
        ...base,
        kind: 'tool',
        ...details,
        detail: details.detail.slice(0, 300),
        input: details.input?.slice(0, MAX_TOOL_TEXT),
        done,
        failed:
          raw.status === 'failed' ||
          raw.status === 'declined' ||
          raw.success === false ||
          (typeof raw.exitCode === 'number' && raw.exitCode !== 0),
        output:
          typeof raw.aggregatedOutput === 'string'
            ? raw.aggregatedOutput.slice(0, MAX_TOOL_TEXT)
            : prior?.kind === 'tool'
              ? prior.output
              : undefined,
        endAt: done ? nextAt() : undefined,
      };
      items.set(itemId, item);
      if (done) {
        finalized.add(itemId);
        patches.delete(itemId);
      }
      onItem(item, done);
    }

    function notification(method: string, params: Obj) {
      if (method === 'turn/completed') {
        turnSettled = true;
        const turn = obj(params.turn);
        if (!stopped) {
          for (const raw of list(turn.items)) {
            if (raw.status !== 'inProgress') emitItem(raw, true);
          }
          for (const item of answers.values()) closeApproval(item, false);
        }
        if (turn.status === 'completed' || turn.status === 'interrupted') return finish(turn.status);
        return finish(new Error(str(obj(turn.error).message) || turnError || 'Codex reported a failed turn.'));
      }
      if (stopped) return;
      if (method === 'error') {
        if (params.willRetry === false) turnError = str(obj(params.error).message);
        return;
      }
      if (method === 'thread/tokenUsage/updated') {
        const usage = obj(params.tokenUsage);
        const used = obj(usage.last).totalTokens;
        const window = usage.modelContextWindow;
        if (typeof used === 'number') onUsage(used, typeof window === 'number' ? window : null);
        return;
      }
      if (method === 'item/started' || method === 'item/completed')
        return emitItem(obj(params.item), method === 'item/completed');
      const itemId = str(params.itemId);
      if (!itemId || finalized.has(itemId) || typeof params.delta !== 'string' || !params.delta) return;
      const prior = items.get(itemId);
      if (method === 'item/agentMessage/delta' && (!prior || prior.kind === 'message')) {
        const item: Message = {
          id: prior?.id ?? randomUUID(),
          at: prior?.at ?? nextAt(),
          kind: 'message',
          by: 'codex',
          text: (prior?.text ?? '') + params.delta,
        };
        items.set(itemId, item);
        onItem(item, false);
      } else if (
        (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') &&
        prior?.kind === 'tool'
      ) {
        const output = `${prior.output ?? ''}${params.delta}`.slice(0, MAX_TOOL_TEXT);
        if (output === prior.output) return;
        const item = { ...prior, output };
        items.set(itemId, item);
        onItem(item, false);
      }
    }

    function hear(message: Obj) {
      const { id } = message;
      const method = str(message.method);
      const params = obj(message.params);
      // The turn is over, but the child is still read while it stops. Only a confirmation that this turn ended counts.
      const turnOf = method === 'turn/completed' || method === 'turn/started' ? obj(params.turn).id : params.turnId;
      if (terminal) {
        if (turnId && method === 'turn/completed' && params.threadId === threadId && turnOf === turnId)
          turnSettled = true;
        return;
      }
      if (rpcId(id) && (!isApproval(method) || stopped || !sentTurn || params.threadId !== threadId))
        return send(refused(id, method));
      if (!sentTurn || params.threadId !== threadId) return;
      const resolved = method === 'serverRequest/resolved';
      if (!resolved && !str(turnOf)) {
        if (rpcId(id)) send(refused(id, method));
        return;
      }
      if (!turnId) {
        // Only we start turns in this child, on a thread that was idle, so the first one to start is ours. Codex
        // can publish events, including requests, before saying so.
        if (method === 'turn/started') return adopt(str(turnOf));
        if (early.length >= 1_024) return finish(new Error('Codex sent too many events before identifying its turn.'));
        early.push(message);
        return;
      }
      if (resolved && rpcId(params.requestId)) {
        const item = answers.get(params.requestId);
        if (item && answers.delete(params.requestId) && !stopped) closeApproval(item, false);
        return;
      }
      if (turnOf !== turnId) {
        if (rpcId(id)) send(refused(id, method));
        return;
      }
      if (rpcId(id)) void approve(id, method, params).catch((error: unknown) => finish(err(error)));
      else notification(method, params);
    }

    const bootTimer = setTimeout(() => finish(new Error('Codex did not start its turn in time.')), BOOT_MS);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();

    async function start() {
      await initialize(server);
      const config = obj((await request('config/read', { cwd: folder, includeLayers: false })).config);
      checkTools(config);
      // Codex merges config tables, so an empty table does not disable existing MCP servers.
      const servers = Object.keys(obj(config.mcp_servers));
      const full = access === 'full';
      const approvalPolicy = full ? 'never' : 'on-request';
      const sandbox = full ? 'danger-full-access' : 'read-only';
      const sandboxPolicy = full ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false };
      const options = {
        cwd: folder,
        config: servers.length
          ? { mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])) }
          : undefined,
        // A new thread starts on the picked model. A resumed one keeps its provider; `turn/start` sets the model.
        model: sessionId === null ? model : undefined,
        approvalPolicy,
        approvalsReviewer: 'user',
        sandbox,
      };
      const opened =
        sessionId === null
          ? await request('thread/start', { ...options, ephemeral: false })
          : await request('thread/resume', { ...options, threadId: sessionId, excludeTurns: true });
      const thread = obj(opened.thread);
      if (
        opened.cwd !== folder ||
        opened.approvalPolicy !== approvalPolicy ||
        opened.approvalsReviewer !== 'user' ||
        obj(opened.sandbox).type !== sandboxPolicy.type ||
        (!full && obj(opened.sandbox).networkAccess === true)
      ) {
        throw new Error('Codex did not apply the requested working directory and access settings; no prompt was sent.');
      }
      threadId = str(thread.id);
      if (
        !threadId ||
        (sessionId !== null && threadId !== sessionId) ||
        thread.ephemeral !== false ||
        obj(thread.status).type !== 'idle'
      ) {
        throw new Error('Codex did not open the requested persistent, idle thread; no prompt was sent.');
      }
      if (stopped || terminal) return;
      if (sessionId === null) {
        const path = str(thread.path);
        if (!isAbsolute(path)) throw new Error('Codex did not return an absolute path for the new session.');
        newRollout = path;
      }
      onSession(threadId, newRollout);
      if (stopped || terminal) return;
      sentTurn = true;
      // The model, effort and speed hold for later turns too, so every turn says them.
      const started = await (
        compact
          ? request('thread/compact/start', { threadId })
          : request('turn/start', {
              threadId,
              input: userInput({ text, images }),
              model,
              effort: effort || null,
              serviceTier,
              approvalPolicy,
              sandboxPolicy,
            })
      ).catch((error: unknown) => {
        // Codex refused it, so no turn runs.
        if (!terminal) turnSettled = true;
        throw error;
      });
      // A compaction's turn is only known from its `turn/started` event.
      adopt(str(obj(started.turn).id));
    }
    void start().catch((error: unknown) => finish(err(error)));

    const outcome = await result;
    signal.removeEventListener('abort', stop);
    // Completion can arrive before the answer to a steer. Allow a late acknowledgement before closing.
    if (steering.size && outcome === 'completed') {
      const timer = setTimeout(server.end, STOP_MS);
      await Promise.allSettled(steering);
      clearTimeout(timer);
    }
    const closed = await server.close();
    // A closed App Server pipe does not prove a command in another process group has stopped.
    if (!closed || (sentTurn && !turnSettled)) {
      const detail = outcome instanceof Error ? ` ${outcome.message}` : '';
      throw new CodexTeardownError(`Could not confirm that Codex and its commands stopped.${detail}`);
    }
    // App Server allocates the ID before writing its history. Leave it provisional if stat fails.
    if (threadId && newRollout) {
      const exists = await hasRollout(newRollout).catch(() => undefined);
      if (exists !== undefined) onSession(exists ? threadId : null);
    }
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
}

export const COMPACT = '/compact';
// What a Codex message box offers after a `/` besides skills.
const COMMANDS: Command[] = [
  { name: 'compact', description: 'Summarize the conversation so far to free up context', hint: '', skill: false },
];
// How long the lists of models and skills are kept before Codex is asked again.
const CATALOG_MS = 60_000;

type Read<T> = (request: AppServer['request'], folder: string) => Promise<T>;
// Asks a short-lived App Server in `folder`, then stops it. Codex's own requests to us are refused.
async function ask<T>(binary: string, path: string, read: Read<T>) {
  const folder = await realpath(path);
  let fail!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  failed.catch(() => {});
  const server = openAppServer(
    binary,
    folder,
    (message) => rpcId(message.id) && server.send(refused(message.id, str(message.method))),
    fail,
  );
  const timer = setTimeout(() => fail(new Error('Codex did not answer in time.')), BOOT_MS);
  try {
    return await Promise.race([initialize(server).then(() => read(server.request, folder)), failed]);
  } finally {
    clearTimeout(timer);
    await server.close();
  }
}

// Every model Codex lists, the one Codex calls its default first. Only the effort levels acocrew has a name for are
// offered.
const listModels: Read<Model[]> = async (request) => {
  const data: Obj[] = [];
  let cursor = '';
  do {
    const page = await request('model/list', cursor ? { cursor } : {});
    data.push(...list(page.data));
    cursor = str(page.nextCursor);
  } while (cursor);
  const known = new Set(EFFORTS.map((option) => option.id));
  const isDefault = (model: Obj) => Number(model.isDefault === true);
  return data
    .toSorted((a, b) => isDefault(b) - isDefault(a))
    .map((model) => ({
      id: str(model.model),
      name: str(model.displayName),
      hint: [isDefault(model) && 'Default.', str(model.description)].filter(Boolean).join(' '),
      bigContext: false,
      fast: false,
      efforts: list(model.supportedReasoningEfforts)
        .map((option) => str(option.reasoningEffort))
        .filter((id) => known.has(id)),
      defaultEffort: str(model.defaultReasoningEffort),
      speeds: list(model.serviceTiers).map((tier) => ({
        id: str(tier.id),
        name: str(tier.name),
        hint: str(tier.description),
      })),
      window: null,
    }));
};

// `/compact` and the skills Codex has in `folder`, each name once. A skill is used by writing `$name`.
const listCommands: Read<Command[]> = async (request, folder) => {
  const { data } = await request('skills/list', { cwds: [folder] });
  const skills = list(data)
    .flatMap((entry) => list(entry.skills))
    .filter((skill) => skill.enabled === true);
  const unique = skills.filter((skill, at) => skills.findIndex((other) => other.name === skill.name) === at);
  const listed = unique.map(({ name, description }) => ({
    name: str(name),
    description: str(description),
    hint: '',
    skill: true,
  }));
  return [...COMMANDS, ...listed];
};

// `home` is where Codex is asked for its models: they are the same in every folder.
export function createCodex(binary: string, home: string): Codex {
  const models = remember(CATALOG_MS, (folder) => ask(binary, folder, listModels));
  const commands = remember(CATALOG_MS, (folder) => ask(binary, folder, listCommands));
  return { turn: createCodexTurn(binary), models: () => models(home), commands };
}
