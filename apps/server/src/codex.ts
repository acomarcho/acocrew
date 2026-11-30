import type { Access, Answer, Item } from '@acocrew/shared';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { defaultModel, enabledSkills, modelPages } from './codex-catalog.ts';
import { parseCodexCommand } from './codex-commands.ts';
import { checkCodexConfig, CODEX_DEFAULT_MODEL, spawnCodex } from './codex-process.ts';
import { nextAt } from './translate.ts';

export { CODEX_DEFAULT_MODEL, findCodex } from './codex-process.ts';
export type CodexTurn = (params: {
  cwd: string;
  sessionId: string | null;
  pendingRollout?: string | null;
  previousModel?: string;
  previousEffort?: string;
  text: string;
  imagePaths?: string[];
  model: string;
  effort: string;
  access: Access;
  fast?: boolean;
  codexStandard?: boolean;
  signal: AbortSignal;
  onStarted?: () => void;
  onSession: (id: string | null, pendingRollout?: string) => void;
  onItem: (item: Item, save: boolean) => void;
  onContext?: (used: number, capacity: number | null) => void;
  onApproval: (item: Item) => Promise<Answer | null>;
}) => Promise<'completed' | 'interrupted'>;

type Obj = Record<string, unknown>;
type RpcId = string | number;
type Tool = Extract<Item, { kind: 'tool' }>;
type Message = Extract<Item, { kind: 'message' }>;
export class CodexTeardownError extends Error {}

type Outcome = Awaited<ReturnType<CodexTurn>> | Error;
const obj = (value: unknown): Obj =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {};
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const rpcId = (value: unknown): value is RpcId => typeof value === 'string' || typeof value === 'number';
const err = (value: unknown) => (value instanceof Error ? value : new Error(String(value)));
const MAX_TOOL_TEXT = 20_000;
const BOOT_MS = 30_000;
const STOP_MS = 1_000;
const commandApproval = 'item/commandExecution/requestApproval';
const fileApproval = 'item/fileChange/requestApproval';
const userInput = 'item/tool/requestUserInput';
const isInteractive = (method: string) => method === commandApproval || method === fileApproval || method === userInput;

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
    case userInput:
      return { answers: {} };
    case 'mcpServer/elicitation/request':
      return { action: 'decline' };
    case 'item/tool/call':
      return { success: false, contentItems: [] };
  }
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

function questionDetails(params: Obj) {
  // Default mode sends isBlocking: false, but Codex still waits for the tool response. We support
  // either UI hint for untimed questions; the shared card isn't a timer or a password prompt.
  if (
    typeof params.isBlocking !== 'boolean' ||
    params.autoResolutionMs != null ||
    !Array.isArray(params.questions) ||
    !params.questions.length
  )
    return;
  const questions: (NonNullable<Tool['questions']>[number] & { id: string; allowText: boolean })[] = [];
  const ids = new Set<string>();
  for (const raw of params.questions) {
    const { id, header, question, isOther, isSecret, options } = obj(raw);
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      ids.has(id) ||
      typeof header !== 'string' ||
      typeof question !== 'string' ||
      !question.trim() ||
      (isOther !== undefined && typeof isOther !== 'boolean') ||
      (isSecret !== undefined && isSecret !== false) ||
      (options != null && !Array.isArray(options))
    )
      return;
    ids.add(id);
    const choices: { label: string; description: string }[] = [];
    const labels = new Set<string>();
    for (const rawOption of options ?? []) {
      const { label, description } = obj(rawOption);
      if (typeof label !== 'string' || !label.trim() || labels.has(label) || typeof description !== 'string') return;
      labels.add(label);
      choices.push({ label, description });
    }
    questions.push({
      id,
      header,
      question,
      options: choices,
      multiSelect: false,
      allowText: !choices.length || isOther === true,
    });
  }
  const input = JSON.stringify({ questions });
  if (input.length > MAX_TOOL_TEXT) return;
  return { name: 'Questions', detail: questions[0].question, input, questions };
}

function questionResponse(questions: NonNullable<ReturnType<typeof questionDetails>>['questions'], raw: unknown) {
  const reply = obj(raw);
  if (Object.keys(reply).length !== questions.length) return;
  const answers: [string, { answers: string[] }][] = [];
  for (const question of questions) {
    if (!Object.hasOwn(reply, question.id)) return;
    const value = reply[question.id];
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_TOOL_TEXT) return;
    const choice = question.options.some((option) => option.label === value);
    if (!choice && !question.allowText) return;
    // Match the native client: choice labels are plain; typed notes use a separate entry.
    const selected = choice ? [value] : question.options.length ? ['None of the above'] : [];
    if (!choice) selected.push(`user_note: ${value.trim()}`);
    answers.push([question.id, { answers: selected }]);
  }
  return { answers: Object.fromEntries(answers) };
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
    previousModel,
    previousEffort,
    text,
    imagePaths,
    model,
    effort,
    access,
    fast,
    codexStandard,
    signal,
    onStarted,
    onSession,
    onContext,
    onItem,
    onApproval,
  }) => {
    if (signal.aborted) return 'interrupted';
    // After a crash only provisional IDs can be discarded, and only if Codex never wrote their history.
    if (pendingRollout && !(await hasRollout(pendingRollout))) {
      sessionId = null;
      onSession(null);
    }
    if (signal.aborted) return 'interrupted';
    const command = parseCodexCommand(text);
    const serviceTier = fast ? 'priority' : codexStandard ? 'default' : undefined;
    if (command?.kind === 'compact' && sessionId === null) {
      throw new Error('Send a message before compacting this thread.');
    }
    if (command && imagePaths?.length) throw new Error('Codex commands do not take attachments.');
    const startMethod =
      command?.kind === 'compact' ? 'thread/compact/start' : command?.kind === 'review' ? 'review/start' : 'turn/start';
    const folder = await realpath(cwd);
    if (signal.aborted) return 'interrupted';

    const group = process.platform !== 'win32';
    const child = spawnCodex(binary, folder);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const waiters = new Map<
      RpcId,
      { method: string; resolve: (response: Obj) => void; reject: (error: Error) => void }
    >();
    const pendingRequests = new Map<RpcId, { item: Tool; method: string }>();
    const seenRequests = new Set<RpcId>();
    const items = new Map<string, Message | Tool>();
    const finalized = new Set<string>();
    const patches = new Map<string, Obj>();
    const early: Obj[] = [];
    let stderr = '';
    let turnError = '';
    let serial = 0;
    let threadId: string | undefined;
    let newRollout: string | undefined;
    let turnId: string | undefined;
    let compactAcknowledged = false;
    let compactTurnId = '';
    let reviewResult: Obj | undefined;
    let reviewActiveTurnId: string | undefined;
    let sentTurn = false;
    let turnSettled = false;
    let stopped = false;
    let terminal = false;
    let closed = false;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    const exited = new Promise<void>((resolve) =>
      child.once('close', () => {
        closed = true;
        resolve();
      }),
    );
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
      for (const waiter of waiters.values()) waiter.reject(new Error('Codex turn ended.'));
      waiters.clear();
      pendingRequests.clear();
    }

    const stop = () => {
      if (stopped || terminal) return;
      stopped = true;
      if (!sentTurn) return finish('interrupted');
      stopTimer = setTimeout(() => finish('interrupted'), STOP_MS);
      // Put the interrupt first so an empty question reply can't start another model step ahead of it.
      interrupt();
      for (const [id, pending] of pendingRequests) {
        send({ id, result: pending.method === userInput ? refusal(userInput) : { decision: 'cancel' } });
      }
      pendingRequests.clear();
    };

    function send(message: Obj) {
      if (!terminal) child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    function request(method: string, params: Obj) {
      if (terminal) return Promise.reject(new Error('Codex turn ended.'));
      const id = ++serial;
      return new Promise<Obj>((resolve, reject) => {
        waiters.set(id, { method, resolve, reject });
        send({ id, method, params });
      });
    }

    function interrupt() {
      // Inline review items and completion use the reply's ID, but interruption targets the runner's active ID.
      const activeTurn = command?.kind === 'review' ? reviewActiveTurnId : turnId;
      if (threadId && turnId && activeTurn) {
        // The reply only acknowledges the request. Keep waiting for the terminal event or the stop deadline.
        void request('turn/interrupt', { threadId, turnId: activeTurn }).catch(() => {});
      }
    }

    function rejectRequest(id: RpcId, method: string) {
      seenRequests.add(id);
      const result = refusal(method);
      send(
        result
          ? { id, result }
          : { id, error: { code: -32601, message: 'This Codex server request is not supported.' } },
      );
    }

    async function handleRequest(id: RpcId, method: string, params: Obj) {
      const itemId = str(params.itemId);
      if (!itemId.trim() || finalized.has(itemId)) return rejectRequest(id, method);
      const patch = patches.get(itemId);
      const question = method === userInput ? questionDetails(params) : undefined;
      const details =
        method === userInput ? question : access === 'ask' ? approvalDetails(method, params, patch) : undefined;
      if (!details || (details.input?.length ?? 0) > MAX_TOOL_TEXT || details.detail.length > MAX_TOOL_TEXT)
        return rejectRequest(id, method);
      const item: Tool = {
        id: randomUUID(),
        at: nextAt(),
        kind: 'tool',
        ...details,
        done: false,
        failed: false,
        ask: 'pending',
      };
      seenRequests.add(id);
      pendingRequests.set(id, { item, method });
      const reply = await onApproval(item).catch(() => null);
      if (terminal || stopped || !pendingRequests.has(id)) return;
      const answer = reply?.toolId === item.id ? reply : null;
      if (question && answer?.decision === 'cancel') return stop();
      pendingRequests.delete(id);
      const stillExact = !finalized.has(itemId) && (method !== fileApproval || patches.get(itemId) === patch);
      const approved = answer?.decision === 'approve' && stillExact;
      if (question) {
        const result = approved ? questionResponse(question.questions, answer.answers) : undefined;
        send({ id, result: result ?? refusal(userInput) });
        return closeApproval(item, Boolean(result));
      }
      const decision =
        approved && answer.answers === undefined ? 'accept' : answer?.decision === 'cancel' ? 'cancel' : 'decline';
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
      if (command?.kind === 'review' && raw.type === 'exitedReviewMode') {
        if (done && str(raw.review).trim()) reviewResult = raw;
        return;
      }
      if (raw.type === 'agentMessage') {
        if (!done || typeof raw.text !== 'string' || !raw.text.trim()) return;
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
          if (Array.isArray(turn.items)) {
            for (const raw of turn.items.map(obj)) {
              if (raw.status !== 'inProgress') emitItem(raw, true);
            }
          }
          // Recent App Servers also emit the review result as an agent message. Keep one copy.
          if (reviewResult) {
            const text = str(reviewResult.review);
            const alreadyShown = [...items].some(
              ([id, item]) => finalized.has(id) && item.kind === 'message' && item.text === text,
            );
            if (!alreadyShown) emitItem({ ...reviewResult, type: 'agentMessage', text }, true);
          }
          for (const { item } of pendingRequests.values()) closeApproval(item, false);
          if (command?.kind === 'compact' && turn.status === 'completed') {
            onItem({ id: randomUUID(), at: nextAt(), kind: 'notice', text: 'Context compacted.' }, true);
          }
        }
        if (turn.status === 'completed' || turn.status === 'interrupted') return finish(turn.status);
        return finish(new Error(str(obj(turn.error).message) || turnError || 'Codex reported a failed turn.'));
      }
      if (stopped) return;
      if (method === 'thread/tokenUsage/updated') {
        // `total` accumulates over the session; only the latest call fills the current window.
        const usage = obj(params.tokenUsage);
        const used = obj(usage.last).totalTokens;
        const capacity = usage.modelContextWindow;
        if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) return;
        onContext?.(
          used,
          typeof capacity === 'number' && Number.isSafeInteger(capacity) && capacity > 0 ? capacity : null,
        );
        return;
      }
      if (method === 'turn/plan/updated') {
        if (!Array.isArray(params.plan)) return;
        const todos: Extract<Item, { kind: 'todos' }>['todos'] = [];
        for (const raw of params.plan) {
          const { step, status } = obj(raw);
          if (typeof step !== 'string' || (status !== 'pending' && status !== 'inProgress' && status !== 'completed'))
            return;
          todos.push({
            id: String(todos.length),
            subject: step,
            status: status === 'inProgress' ? 'in_progress' : status,
          });
        }
        onItem({ id: 'todos', kind: 'todos', todos, at: nextAt() }, true);
        return;
      }
      if (method === 'error') {
        if (params.willRetry === false) turnError = str(obj(params.error).message);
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

    function identifyTurn(id: string) {
      turnId = id;
      clearTimeout(bootTimer);
      if (stopped) interrupt();
      else onStarted?.();
      for (const message of early.splice(0)) hear(message);
    }

    function hear(message: Obj) {
      if (terminal) return;
      const { id } = message;
      const method = str(message.method);
      if (!method && rpcId(id)) {
        const waiter = waiters.get(id);
        if (!waiter) return;
        waiters.delete(id);
        if (message.error) {
          if (waiter.method === startMethod && !compactTurnId) turnSettled = true;
          waiter.reject(new Error(`Codex ${waiter.method}: ${str(obj(message.error).message) || 'request failed'}`));
        } else {
          waiter.resolve(obj(message.result));
          if (waiter.method === 'thread/compact/start') {
            compactAcknowledged = true;
            if (compactTurnId) identifyTurn(compactTurnId);
          }
        }
        return;
      }
      const params = obj(message.params);
      if (rpcId(id)) {
        // Never answer a replay, even if its ID is no longer waiting for a reply.
        if (seenRequests.has(id)) return;
        if (!isInteractive(method) || stopped || !sentTurn || params.threadId !== threadId)
          return rejectRequest(id, method);
      }
      if (!sentTurn || params.threadId !== threadId) return;
      const resolved = method === 'serverRequest/resolved';
      const startsTurn = method === 'turn/started' && !rpcId(id);
      const eventTurn = startsTurn || method === 'turn/completed' ? obj(params.turn).id : params.turnId;
      if (command?.kind === 'review' && startsTurn && typeof eventTurn === 'string' && eventTurn) {
        if (!reviewActiveTurnId) {
          reviewActiveTurnId = eventTurn;
          if (stopped) interrupt();
        }
        return;
      }
      if (!turnId && command?.kind === 'compact' && startsTurn && typeof eventTurn === 'string' && eventTurn) {
        // Compact returns only an acknowledgment. Use the start event, never a stray completion, for its ID.
        compactTurnId ||= eventTurn;
        if (compactAcknowledged) identifyTurn(compactTurnId);
        return;
      }
      if (!resolved && !str(eventTurn)) {
        if (rpcId(id)) rejectRequest(id, method);
        return;
      }
      if (!turnId) {
        // Codex can publish events, including requests, before replying to turn/start.
        if (early.length >= 1_024) return finish(new Error('Codex sent too many events before identifying its turn.'));
        early.push(message);
        return;
      }
      if (resolved && rpcId(params.requestId)) {
        const pending = pendingRequests.get(params.requestId);
        if (pending && pendingRequests.delete(params.requestId) && !stopped) closeApproval(pending.item, false);
        return;
      }
      if (eventTurn !== turnId) {
        if (rpcId(id)) rejectRequest(id, method);
        return;
      }
      if (rpcId(id)) void handleRequest(id, method, params).catch((error: unknown) => finish(err(error)));
      else notification(method, params);
    }

    const bootTimer = setTimeout(() => finish(new Error('Codex did not start its turn in time.')), BOOT_MS);
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4_000);
    });
    child.on('error', (error) => finish(new Error(`Could not launch Codex: ${error.message}`)));
    child.stdin.on('error', (error) => finish(new Error(`Lost Codex's input: ${error.message}`)));
    child.stdout.on('error', (error) => finish(new Error(`Lost Codex's output: ${error.message}`)));
    child.once('close', (code, sig) =>
      finish(
        new Error(
          `Codex closed before finishing its turn (${sig ?? code ?? 'no exit status'}).${stderr.trim() ? `\n${stderr.trim()}` : ''}`,
        ),
      ),
    );
    lines.on('line', (line: string) => {
      if (!line.trim() || (terminal && (turnSettled || (!turnId && !compactAcknowledged)))) return;
      try {
        const message = obj(JSON.parse(line));
        if (!terminal) return hear(message);
        // Cleanup only uses lifecycle notifications for the thread and turn we started.
        const params = obj(message.params);
        if (rpcId(message.id) || params.threadId !== threadId) return;
        const eventTurn = str(obj(params.turn).id);
        if (!eventTurn) return;
        if (!turnId && compactAcknowledged && message.method === 'turn/started') turnId = eventTurn;
        if (message.method === 'turn/completed' && eventTurn === turnId) turnSettled = true;
      } catch (error) {
        finish(new Error(`Could not process a Codex event: ${err(error).message}`));
      }
    });
    lines.on('close', () => {
      // Let the final line and a turn/start reply in the same read finish routing first. The child can close stdout
      // without actually exiting, so waiting only for its exit could leave the thread stuck forever.
      queueMicrotask(() => {
        if (!terminal && !closed) finish(new Error('Codex closed its output before finishing its turn.'));
      });
    });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();

    async function start() {
      await request('initialize', {
        clientInfo: { name: 'acocrew', version: '0.1.0' },
        // 0.160 strips additionalPermissions from command approval requests unless the client opts in.
        capabilities: { experimentalApi: true },
      });
      send({ method: 'initialized' });
      const config = obj((await request('config/read', { cwd: folder, includeLayers: false })).config);
      checkCodexConfig(config);
      // Codex merges config tables, so an empty table does not disable existing MCP servers.
      const servers = Object.keys(obj(config.mcp_servers));
      const full = access === 'full';
      const approvalPolicy = full ? 'never' : 'on-request';
      const sandbox = full ? 'danger-full-access' : 'read-only';
      const sandboxPolicy = full ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false };
      let pickedModel = model === CODEX_DEFAULT_MODEL ? undefined : model;
      const resetModel =
        !command && sessionId !== null && !pickedModel && previousModel && previousModel !== CODEX_DEFAULT_MODEL;
      const resetEffort =
        !command &&
        !effort &&
        (resetModel ||
          (sessionId !== null && (previousEffort || (pickedModel !== undefined && pickedModel !== previousModel))) ||
          (sessionId === null && pickedModel));
      const configuredEffort = model === CODEX_DEFAULT_MODEL ? str(config.model_reasoning_effort) : '';
      let list: Obj | undefined;
      if ((resetModel && !str(config.model)) || (resetEffort && !configuredEffort)) {
        list = { data: await modelPages(request) };
      }
      if (resetModel) {
        pickedModel = defaultModel(config, list);
        if (!pickedModel) throw new Error('Codex did not report its configured default model.');
      }
      const effortModel = pickedModel ?? defaultModel(config, list);
      const listedModel = Array.isArray(list?.data)
        ? list.data.find((entry) => obj(entry).model === effortModel)
        : undefined;
      const turnEffort =
        effort || (resetEffort ? configuredEffort || str(obj(listedModel).defaultReasoningEffort) : '');
      const mentions = new Set([...text.matchAll(/(?:^|[^\w$])\$([\w-]+)/g)].map((match) => match[1]));
      const skills =
        !command && mentions.size
          ? enabledSkills(await request('skills/list', { cwds: [folder], forceReload: true }), folder)
          : [];
      const skillInputs = skills
        .filter(({ name }) => mentions.has(name) && skills.filter((skill) => skill.name === name).length === 1)
        .map(({ name, path }) => ({ type: 'skill', name, path }));
      if (stopped || terminal) return;
      const options = {
        cwd: folder,
        config: servers.length
          ? { mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])) }
          : undefined,
        // Resume natively first, so the saved provider and history are not replaced.
        model: sessionId === null ? pickedModel : undefined,
        // Native slash methods have no tier field; set it on the thread opened for that command.
        serviceTier: command ? serviceTier : undefined,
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
      if (command?.kind === 'compact') {
        await request(startMethod, { threadId });
        return;
      }
      const started = await request(
        startMethod,
        command?.kind === 'review'
          ? {
              threadId,
              target: command.target,
              delivery: 'inline',
            }
          : {
              threadId,
              input: [
                ...(imagePaths ?? []).map((path) => ({ type: 'localImage', path })),
                ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
                ...skillInputs,
              ],
              effort: turnEffort || undefined,
              model: sessionId !== null && pickedModel !== opened.model ? pickedModel : undefined,
              serviceTierForTurn: serviceTier,
              approvalPolicy,
              sandboxPolicy,
            },
      );
      if (terminal) return;
      if (command?.kind === 'review' && started.reviewThreadId !== threadId) {
        throw new Error('Codex did not start the review in this thread.');
      }
      const startedTurnId = str(obj(started.turn).id);
      if (!startedTurnId) throw new Error('Codex did not return a turn ID.');
      identifyTurn(startedTurnId);
    }
    void start().catch((error: unknown) => finish(err(error)));

    const outcome = await result;
    signal.removeEventListener('abort', stop);
    child.stdin.end();
    // Give the protocol a chance to wind down, then kill only this turn's own process group. Waiting here keeps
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
      // A descendant could still hold a pipe open after the child exited. These pipes belong to this turn only.
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      await waitForExit(100);
    }
    lines.close();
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
