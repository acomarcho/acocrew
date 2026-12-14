import {
  MODELS,
  type Access,
  type Answer,
  type Command,
  type Item,
  type McpServer,
  type NewMessage,
  type Status,
  type Thread,
} from '@acocrew/shared';
import type {
  HookCallback,
  SessionCronSummary,
  McpServerConfig,
  Options,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { eq, isNull, ne } from 'drizzle-orm';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { COMPACT, CodexTeardownError, type CodexTurn } from './codex.ts';
import { ongoingItems, saveItem, threadCols, titleMessages, type Db, type StoredThread } from './db.ts';
import { branchOf } from './git.ts';
import type { Hub } from './hub.ts';
import type { Files } from './files.ts';
import type { Images } from './images.ts';
import { throughProxy, type Proxy } from './proxy.ts';
import { remember } from './remember.ts';

// How the model proxy is set up right now, and how many tokens one of its models keeps in view.
type ProxyNow = { read(): Proxy; windowOf(model: string): number | null };
import { channels, threads } from './schema.ts';
import { inferTitle, TITLE_MESSAGES } from './title.ts';
import { dropUnsignedThinking } from './transcript.ts';
import { contextUsed, createTranslator, nextAt, wasAborted, type Out } from './translate.ts';

// The part of the Claude Agent SDK we use. Tests pass a fake with the same shape.
export type QueryFn = (params: {
  // A list of messages that stays open for a conversation, or plain words for a single question.
  prompt: string | AsyncIterable<SDKUserMessage>;
  options: Options;
}) => AsyncIterable<SDKMessage> & {
  close(): void;
  interrupt(): Promise<unknown>;
  supportedCommands(): Promise<{ name: string; description: string; argumentHint: string; builtin?: boolean }[]>;
  mcpServerStatus(): Promise<McpServer[]>;
  reconnectMcpServer(name: string): Promise<void>;
};

type Tool = Extract<Item, { kind: 'tool' }>;

// One running Claude process and what we know about it right now.
type Session = {
  input: ReturnType<typeof queue<SDKUserMessage>>;
  // Comes once the thread's previous process has exited (see `start`).
  running: Promise<ReturnType<QueryFn>>;
  translator: ReturnType<typeof createTranslator>;
  // The folder Claude works in.
  folder: string;
  // What the process was started with, as one string, to tell when a message asks for something else.
  launch: string;
  // Fast mode was asked for, and we have not yet heard from Claude whether it really runs.
  fastUnconfirmed: boolean;
  access: Access;
  // Claude is in the middle of a turn.
  busy: boolean;
  // The last turn ended in an error.
  failed: boolean;
  // Background work Claude is waiting on, in its own words.
  tasks: string[];
  // When Claude has asked to be woken up (ScheduleWakeup, CronCreate, /loop). The timers live in the process.
  wakeups: SessionCronSummary[];
  // Since when Claude has been at it without a break. Null while it has nothing going on or waits for the user.
  since: number | null;
  // Approval prompts and questions waiting for the user: tool id -> how to hand over the answer.
  asks: Map<string, (answer: Answer | null) => void>;
  // We closed it on purpose, so whatever it still says is ignored.
  closed: boolean;
  idle?: NodeJS.Timeout;
};

// One child per turn. Follow-ups need its native turn ID before they can steer it.
type CodexSession = {
  access: Access;
  compact: boolean;
  starting: NewMessage[];
  steer?: (message: NewMessage) => void;
  abort: AbortController;
  run: Promise<void>;
  live: Map<string, Item>;
  asks: Session['asks'];
  since: number | null;
  teardownError?: CodexTeardownError;
};

// A Claude process with nothing to do for this long is closed. The next message starts a new one.
const IDLE_MS = 10 * 60_000;
// How long Stop waits for Claude to wind down politely before the process is closed anyway.
const INTERRUPT_MS = 3000;

// How long the answer to "what can Claude run in this folder" is kept before Claude is asked again.
const COMMANDS_MS = 60_000;

// Commands Claude offers that have no place in a chat shared by a team. Some only change how a terminal looks
// or works. Some change settings that our own pickers or the server machine's Claude account own (`/config`
// writes to that account's settings file). Some cut the thread off from its conversation, or are internal.
const HIDDEN = new Set(
  `color doctor focus heapdump reload-plugins
  advisor auto-mode-setup autocompact config design design-consent design-revoke effort extra-usage fast import mcp
  model output-style usage-credits
  agents clear rename __remote-workflow workflow-launch-exec`.split(/\s+/),
);

// What a Claude process is started with. These are fixed for as long as the process lives. A model that is not
// one of Claude's own runs through the model proxy, and `login` is how it signs in there. Claude Code puts that
// sign-in before the machine's own Claude login, so nothing else has to be taken away.
function launchOptions({ model, effort, context, fast }: NewMessage, proxy: ProxyNow) {
  const spec = MODELS.find((option) => option.id === model);
  const big = Boolean(spec?.bigContext && context === '1m');
  const routed = spec ? undefined : throughProxy(model, proxy.read(), proxy.windowOf(model));
  // Newer models get the 1M window with or without the suffix, so 200k means switching 1M off.
  const env: Record<string, string> = big ? {} : { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' };
  return {
    // The 1M context window is asked for with a suffix on the model name.
    model: big ? `${model}[1m]` : model,
    effort: effort as Options['effort'],
    settings: {
      // Always said out loud, so the server user's own Claude settings cannot switch fast mode on.
      fastMode: Boolean(spec?.fast && fast),
      // The same goes for auto-compaction. Without it a long thread fills its context window and stops with
      // "Prompt is too long", and the command to switch it back on is hidden here.
      autoCompactEnabled: true,
      env: { ...env, ...routed?.env },
    },
    login: routed?.login,
  };
}

// How a scheduled wakeup reads in the thread. A one-time one is a cron line for a single minute of the day.
function wakeupLine({ schedule, recurring }: SessionCronSummary) {
  const [minute, hour] = schedule.split(' ');
  if (recurring) return `Wakes up on a repeating schedule (${schedule})`;
  return `Wakes up at ${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
}

// Everything Claude still has going on that will make it speak up by itself.
const pending = (session: Session) => [...session.tasks, ...session.wakeups.map(wakeupLine)];

// A list you can keep adding to while someone else is reading from it.
function queue<T>() {
  const items: T[] = [];
  let closed = false;
  let wake = () => {};
  return {
    push(item: T) {
      items.push(item);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        while (items.length) yield items.shift()!;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
}

// Runs Claude for threads: one process per thread, listened to for as long as it lives. `tools` makes what Claude in
// a thread can use on acocrew itself (see tools.ts), a new set for each process.
export function createRunner(
  db: Db,
  hub: Hub,
  query: QueryFn,
  images: Images,
  files: Files,
  proxy: ProxyNow,
  tools: (threadId: string) => McpServerConfig,
  codex?: CodexTurn,
) {
  const sessions = new Map<string, Session>();
  // Each thread's last process, until it has really exited. Closed or not, it can still be writing the conversation.
  const exits = new Map<string, Promise<unknown>>();
  const codexSessions = new Map<string, CodexSession>();
  let codexClosing = false;
  const folderAndSession = (threadId: string) =>
    db
      .select({
        path: threads.path,
        repo: channels.path,
        sessionId: threads.sessionId,
        pendingRollout: threads.codexPendingRollout,
      })
      .from(threads)
      .innerJoin(channels, eq(channels.id, threads.channelId))
      .where(eq(threads.id, threadId))
      .get()!;

  function addItem(threadId: string, item: Item) {
    saveItem(db, threadId, item);
    hub.toThread(threadId, { type: 'item', threadId, item });
  }

  function emit(threadId: string, outs: Out[]) {
    for (const out of outs) {
      if (out.type === 'item' && out.save) addItem(threadId, out.item);
      else hub.toThread(threadId, { ...out, threadId });
    }
  }

  // Adds what is only known while the process runs to a stored thread row.
  const withLive = (row: StoredThread): Thread => {
    const session = sessions.get(row.id);
    const codexSession = codexSessions.get(row.id);
    return { ...row, tasks: session ? pending(session) : [], since: session?.since ?? codexSession?.since ?? null };
  };

  // Saves a change to a thread and tells everyone who sees it. `news` is a change people want to look at: it moves the
  // thread to the top of the list, and makes it unseen for whoever does not have it on screen. A change that comes
  // in after the thread was deleted (a name, a branch) has nothing left to change.
  function setThread(threadId: string, patch: Partial<StoredThread>, news = true) {
    const set = news ? { ...patch, updatedAt: Date.now() } : patch;
    const row = db.update(threads).set(set).where(eq(threads.id, threadId)).returning(threadCols).get();
    if (row) hub.thread(withLive(row));
  }

  // Claude can switch branches while it works, so the branch is read again after it did something.
  async function noteBranch(threadId: string) {
    const folder = db
      .select({ path: threads.path, repo: channels.path, branch: threads.branch })
      .from(threads)
      .innerJoin(channels, eq(channels.id, threads.channelId))
      .where(eq(threads.id, threadId))
      .get()!;
    const branch = await branchOf(folder.path ?? folder.repo);
    if (branch !== folder.branch) setThread(threadId, { branch }, false);
  }

  // Tools that never finished are marked failed, and `closing` says why.
  function cutShort(threadId: string, closing: (wasOpen: boolean) => Item | false) {
    const open = ongoingItems(db, threadId).filter((item) => item.kind === 'tool' && !item.done) as Tool[];
    for (const item of open) addItem(threadId, { ...item, done: true, failed: true, endAt: nextAt() });
    const last = closing(open.length > 0);
    if (last) addItem(threadId, last);
  }

  const note = (kind: 'error' | 'notice', text: string): Item => ({ id: randomUUID(), kind, text, at: nextAt() });

  // Works out the thread's status from what Claude is doing, and tells everyone when it changed.
  function sync(threadId: string) {
    const session = sessions.get(threadId);
    if (!session) return;
    const waitingOnUser = session.asks.size > 0;
    const tasks = pending(session);
    const quiet = !session.busy && !tasks.length && !waitingOnUser;
    let status: Status = 'done';
    if (tasks.length) status = 'waiting';
    if (session.busy) status = 'working';
    if (quiet && session.failed) status = 'failed';
    if (waitingOnUser) status = 'needs';
    session.since = quiet || waitingOnUser ? null : (session.since ?? Date.now());

    clearTimeout(session.idle);
    if (quiet) session.idle = setTimeout(() => close(threadId), IDLE_MS).unref();

    const shown = JSON.stringify([status, tasks]);
    if (shown === lastShown.get(threadId)) return;
    lastShown.set(threadId, shown);
    setThread(threadId, { status });
  }
  const lastShown = new Map<string, string>();

  function start(threadId: string, message: NewMessage): Session {
    // Kept as it is, so that `send` can tell a change by comparing it with the same function's answer.
    const options = launchOptions(message, proxy);
    const { login, ...launch } = options;
    const { path, repo, sessionId } = folderAndSession(threadId);
    const folder = path ?? repo;
    const before = ongoingItems(db, threadId).find((item) => item.kind === 'todos');
    const input = queue<SDKUserMessage>();
    let session!: Session;
    // Started the way the SDK would, only so that we see when the process has really exited. One that could not
    // start (no pid) never ran.
    let exited: Promise<unknown> | undefined;
    const spawnClaudeCodeProcess: Options['spawnClaudeCodeProcess'] = ({ command, args, cwd, env, signal }) => {
      const child = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'inherit'] });
      if (child.pid) exited = new Promise((resolve) => child.once('exit', resolve));
      return child;
    };

    // Claude calls this before any tool that is not plainly safe, and for its questions to the user.
    const canUseTool: Options['canUseTool'] = async (name, toolInput, { signal, suggestions, toolUseID }) => {
      // After Stop the process may still ask for things while it winds down. The answer is no.
      if (session.closed) return { behavior: 'deny', message: 'Stopped.' };
      const allow: PermissionResult = { behavior: 'allow', updatedInput: toolInput };
      if (session.access === 'full' && name !== 'AskUserQuestion') return allow;

      emit(threadId, session.translator.ask(toolUseID, name, toolInput));
      const answer = await new Promise<Answer | null>((resolve) => {
        session.asks.set(toolUseID, resolve);
        signal.addEventListener('abort', () => resolve(null));
        sync(threadId);
      });
      session.asks.delete(toolUseID);
      if (session.closed) return { behavior: 'deny', message: 'Stopped.' };
      const approved = answer?.decision === 'approve' || answer?.decision === 'always';
      emit(threadId, session.translator.answered(toolUseID, approved ? 'approved' : 'declined'));
      sync(threadId);

      // Cancel is a no that also ends Claude's turn, instead of letting it try something else.
      if (!approved) {
        return {
          behavior: 'deny',
          message: 'The user declined this action.',
          interrupt: answer?.decision === 'cancel',
        };
      }
      if (answer.answers) return { behavior: 'allow', updatedInput: { ...toolInput, answers: answer.answers } };
      // "Always allow" passes back the rule Claude itself suggests for this action. It lasts as long as the
      // process lives. Without a suggestion it is a plain yes, since a rule of our own would be too broad.
      if (answer.decision !== 'always' || !suggestions?.length) return allow;
      const rules = suggestions.map((rule) => ({ ...rule, destination: 'session' as const }));
      return { ...allow, updatedPermissions: rules };
    };

    // At the end of every turn Claude says which wakeups it still has scheduled.
    const onStop: HookCallback = async (hook) => {
      if (hook.hook_event_name !== 'Stop' || session.closed) return {};
      session.wakeups = hook.session_crons ?? [];
      sync(threadId);
      return {};
    };

    // Two processes must not write one conversation, so this one waits until the thread's last one has exited
    // (after Stop it can take a few seconds to wind down). Messages wait in `input` meanwhile.
    const running = (exits.get(threadId) ?? Promise.resolve()).then(() => {
      // Stopped or deleted while it waited: there is nothing left to start it for.
      if (session.closed) throw new Error('Closed before it started.');
      // A conversation that ran on the proxy's models is cleaned up for Claude's own (see transcript.ts). If that
      // does not work out, Claude still starts: the conversation may well be fine as it is.
      if (sessionId && MODELS.some((option) => option.id === message.model)) {
        try {
          dropUnsignedThinking(sessionId);
        } catch (err) {
          console.error('Could not clean up the conversation for Claude:', err);
        }
      }
      return query({
        prompt: input,
        options: {
          cwd: folder,
          ...launch,
          resume: sessionId ?? undefined,
          // The SDK hands Claude this environment instead of the server's own, so it is the server's plus the login.
          env: login && { ...process.env, ...login },
          // Claude asks us about every action. With full access we say yes right away.
          permissionMode: 'default',
          canUseTool,
          includePartialMessages: true,
          mcpServers: { acocrew: tools(threadId) },
          hooks: { Stop: [{ hooks: [onStop] }] },
          spawnClaudeCodeProcess,
        },
      });
    });
    session = {
      input,
      running,
      translator: createTranslator(before?.todos),
      folder,
      launch: JSON.stringify(options),
      fastUnconfirmed: launch.settings.fastMode,
      access: message.access,
      busy: false,
      failed: false,
      tasks: [],
      wakeups: [],
      since: null,
      asks: new Map(),
      closed: false,
    };
    sessions.set(threadId, session);
    // The SDK stops reading a closed process after 2 seconds, so its end is not proof the process is gone. A
    // process that never started is gone once the reading ends.
    const gone = listen(threadId, session).then(() => exited);
    exits.set(threadId, gone);
    void gone.then(() => exits.get(threadId) === gone && exits.delete(threadId));
    return session;
  }

  // Reads everything Claude says for as long as the process lives, whether or not anyone just wrote to it.
  async function listen(threadId: string, session: Session) {
    try {
      for await (const msg of await session.running) {
        // Once closed on purpose, keep reading (and ignoring) until the stream ends by itself. Walking away
        // from the stream would kill the process before it has wound down.
        if (!session.closed) hear(threadId, session, msg);
      }
      if (!session.closed) throw new Error('Claude stopped unexpectedly.');
    } catch (err) {
      if (session.closed) return;
      fail(threadId, err);
    }
  }

  // The process died or could not start: say why.
  function fail(threadId: string, err: unknown) {
    close(threadId);
    cutShort(threadId, () => note('error', err instanceof Error ? err.message : String(err)));
    setThread(threadId, { status: 'failed' });
  }

  function hear(threadId: string, session: Session, msg: SDKMessage) {
    if (msg.type === 'system' && msg.subtype === 'init') {
      db.update(threads).set({ sessionId: msg.session_id }).where(eq(threads.id, threadId)).run();
      // Claude takes the fast mode setting even when the account cannot run it, and then quietly works at
      // normal speed. Say so, once per process (this message comes at the start of every turn).
      if (session.fastUnconfirmed && msg.fast_mode_state === 'off') {
        const why = msg.fast_mode_disabled_reason?.replaceAll('_', ' ') ?? 'no reason given';
        addItem(threadId, note('notice', `Fast mode is not available (${why}), so Claude runs at normal speed.`));
      }
      session.fastUnconfirmed = false;
    }
    if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
      session.tasks = msg.tasks.filter((task) => !task.ambient).map((task) => task.description);
    }
    // A turn is on from the main agent's first word until its `result`. Claude also starts turns on its own,
    // for example when background work finishes.
    const fromMainAgent = (msg.type === 'stream_event' || msg.type === 'assistant') && !msg.parent_tool_use_id;
    // When background work ends, Claude is told about it and reacts, which is a turn of its own.
    const wakesClaude =
      msg.type === 'system' && msg.subtype === 'task_notification' && !msg.ambient && !msg.skip_transcript;
    if ((fromMainAgent || wakesClaude) && !session.busy) {
      session.busy = true;
      session.failed = false;
    }
    if (msg.type === 'result') {
      session.busy = false;
      session.failed = msg.is_error && !wasAborted(msg);
      // A turn that fails skips the Stop hook. A one-time wakeup may be what started it, and is gone then.
      // Repeating ones stay until Claude deletes them.
      if (msg.is_error) session.wakeups = session.wakeups.filter((cron) => cron.recurring);
      void noteBranch(threadId);
    }
    const used = contextUsed(msg);
    if (used) setThread(threadId, { contextUsed: used }, false);
    emit(threadId, session.translator.translate(msg));
    sync(threadId);
  }

  // Takes the process out of service: from now on what it says is ignored, a new message gets a new process,
  // and anyone waiting on an answer from the user is let go. The process itself still runs.
  function detach(threadId: string) {
    const session = sessions.get(threadId);
    if (!session) return;
    session.closed = true;
    clearTimeout(session.idle);
    for (const letGo of session.asks.values()) letGo(null);
    sessions.delete(threadId);
    lastShown.delete(threadId);
    return session;
  }

  function kill(session: Session) {
    session.input.close();
    void session.running.then(
      (running) => running.close(),
      () => {},
    );
  }

  function close(threadId: string) {
    const session = detach(threadId);
    if (session) kill(session);
  }

  // Other files are put in the folder the agent works in, and the words end with where they are.
  function withFiles(text: string, fileIds: string[], folder: string) {
    const paths = fileIds.length ? files.copyTo(folder, fileIds) : [];
    const listed = paths.length ? ['Attached files:', ...paths.map((path) => `- ${path}`)].join('\n') : '';
    return [text, listed].filter(Boolean).join('\n\n');
  }

  function savePartial(threadId: string, session: CodexSession) {
    for (const item of session.live.values()) addItem(threadId, item);
    session.live.clear();
  }

  function answerCodex(threadId: string, session: CodexSession, itemId: string, answer: Answer | null) {
    const resolve = session.asks.get(itemId);
    if (!resolve) return false;
    session.asks.delete(itemId);
    resolve(answer);
    if (!session.asks.size) {
      session.since = Date.now();
      setThread(threadId, { status: 'working' });
    }
    return true;
  }

  async function runCodex(threadId: string, session: CodexSession, runTurn: CodexTurn, message: NewMessage) {
    const { signal } = session.abort;
    try {
      const { model, effort, serviceTier = null, access } = message;
      const { path, repo, sessionId, pendingRollout } = folderAndSession(threadId);
      const folder = path ?? repo;
      const input = ({ text, images: imageIds, files: fileIds }: NewMessage) => ({
        text: withFiles(text, fileIds, folder),
        images: imageIds.map((id) => {
          const { type, file } = images.find(id)!;
          return `data:${type};base64,${readFileSync(file, 'base64')}`;
        }),
      });
      const result = await runTurn({
        cwd: folder,
        sessionId,
        pendingRollout,
        ...input(message),
        model,
        effort,
        serviceTier,
        access,
        signal,
        onSteerReady(steer) {
          session.steer = async (next) => {
            try {
              await steer(input(next));
            } catch (error) {
              if (!signal.aborted)
                addItem(threadId, note('error', `Could not confirm delivery of your follow-up. ${String(error)}`));
            }
          };
          for (const next of session.starting.splice(0)) session.steer(next);
        },
        onUsage(used, window) {
          setThread(threadId, { contextUsed: used, contextWindow: window }, false);
        },
        onSession(id, pendingRollout) {
          db.update(threads)
            .set({ sessionId: id, codexPendingRollout: pendingRollout ?? null })
            .where(eq(threads.id, threadId))
            .run();
        },
        onItem(item, save) {
          if (signal.aborted) return;
          if (save) {
            session.live.delete(item.id);
            addItem(threadId, item);
            if (item.kind === 'tool' && item.done) answerCodex(threadId, session, item.id, null);
          } else {
            const prior = session.live.get(item.id);
            session.live.set(item.id, item);
            if (item.kind === 'message' && prior?.kind === 'message' && item.text.startsWith(prior.text)) {
              hub.toThread(threadId, {
                type: 'delta',
                itemId: item.id,
                text: item.text.slice(prior.text.length),
                threadId,
              });
            } else {
              hub.toThread(threadId, { type: 'item', item, threadId });
            }
          }
        },
        onApproval(item) {
          if (signal.aborted) return Promise.resolve(null);
          return new Promise((resolve) => {
            session.asks.set(item.id, resolve);
            session.since = null;
            addItem(threadId, item);
            setThread(threadId, { status: 'needs' });
          });
        },
      });
      if (signal.aborted) return;
      savePartial(threadId, session);
      if (result === 'interrupted') {
        cutShort(threadId, () => note('notice', `Stopped.${dropped(session)}`));
      } else {
        if (session.starting.length) addItem(threadId, note('error', dropped(session).trim()));
        void noteBranch(threadId);
      }
      session.since = null;
      setThread(threadId, { status: 'done' });
    } catch (err) {
      if (err instanceof CodexTeardownError) session.teardownError = err;
      if (signal.aborted) throw err;
      session.since = null;
      savePartial(threadId, session);
      cutShort(threadId, () => note('error', `${err instanceof Error ? err.message : String(err)}${dropped(session)}`));
      setThread(threadId, { status: 'failed' });
    } finally {
      for (const resolve of session.asks.values()) resolve(null);
      session.asks.clear();
      if (!signal.aborted && !session.teardownError) codexSessions.delete(threadId);
    }
  }

  function dropped(session: CodexSession) {
    const count = session.starting.length;
    return count
      ? ` ${count} follow-up ${count === 1 ? 'message was' : 'messages were'} not sent. Send again to continue.`
      : '';
  }

  function sendCodex(threadId: string, message: NewMessage) {
    const current = codexSessions.get(threadId);
    if (current) {
      if (current.steer) current.steer(message);
      else current.starting.push(message);
      setThread(threadId, {});
      return;
    }
    if (!codex) {
      addItem(threadId, note('error', 'Codex is not configured on this server.'));
      setThread(threadId, { status: 'failed' });
      return;
    }
    const session: CodexSession = {
      access: message.access,
      compact: message.text === COMPACT,
      starting: [],
      abort: new AbortController(),
      run: Promise.resolve(),
      live: new Map(),
      asks: new Map(),
      since: Date.now(),
    };
    codexSessions.set(threadId, session);
    setThread(threadId, { status: 'working' });
    session.run = runCodex(threadId, session, codex, message);
  }

  async function stopCodex(threadId: string, session: CodexSession, showNotice: boolean) {
    const { signal } = session.abort;
    if (session.teardownError) throw session.teardownError;
    if (signal.aborted) return session.run;
    session.abort.abort();
    for (const resolve of session.asks.values()) resolve(null);
    session.asks.clear();
    try {
      await session.run;
    } catch (err) {
      session.since = null;
      savePartial(threadId, session);
      cutShort(threadId, () => note('error', err instanceof Error ? err.message : String(err)));
      setThread(threadId, { status: 'failed' });
      throw err;
    }
    codexSessions.delete(threadId);
    if (!showNotice) return;
    savePartial(threadId, session);
    cutShort(threadId, () => note('notice', `Stopped.${dropped(session)}`));
    setThread(threadId, { status: 'done' });
  }

  // Asks Claude itself, so the list follows Claude's own rules: which folders skills come from, which one wins
  // when two share a name, and which are for Claude only. The process is never sent a message.
  async function ask(folder: string): Promise<Command[]> {
    const input = queue<SDKUserMessage>();
    const asked = query({ prompt: input, options: { cwd: folder } });
    try {
      const all = await asked.supportedCommands();
      return all
        .filter((command) => !HIDDEN.has(command.name))
        .map(({ name, description, argumentHint, builtin }) => ({
          name,
          description,
          hint: argumentHint,
          // Everything Claude does not ship with is a skill: from the folder, the home folder or a plugin.
          skill: !builtin,
        }));
    } finally {
      input.close();
      asked.close();
    }
  }

  // Threads that were in the middle of something when the server last stopped. Claude waiting for an answer
  // counts: nobody can give it any more.
  for (const { id, status, agent } of db.select(threadCols).from(threads).where(ne(threads.status, 'done')).all()) {
    const interrupted = status !== 'failed';
    cutShort(
      id,
      (wasOpen) =>
        (interrupted || wasOpen) &&
        note(
          'error',
          `The server restarted while ${agent === 'codex' ? 'Codex' : 'Claude'} was busy. Send a message to continue.`,
        ),
    );
    if (interrupted) setThread(id, { status: 'failed' });
  }

  // Threads from before branches were kept, and threads that were on no branch.
  for (const { id } of db.select(threadCols).from(threads).where(isNull(threads.branch)).all()) void noteBranch(id);

  return {
    withLive,
    setThread,

    // What a message can ask Claude to run with `/name` when Claude works in this folder.
    commands: remember(COMMANDS_MS, ask),

    // Saves the user's message and hands it to Claude. If Claude is busy, it picks the message up when it can.
    send(threadId: string, message: NewMessage, userId: string) {
      const {
        text,
        images: imageIds,
        files: fileIds,
        model,
        effort,
        context,
        fast,
        serviceTier = null,
        access,
      } = message;
      const { agent, people } = db
        .select({ agent: threads.agent, people: threads.people })
        .from(threads)
        .where(eq(threads.id, threadId))
        .get()!;
      const item = {
        id: randomUUID(),
        kind: 'message',
        by: 'user',
        userId,
        text,
        images: imageIds,
        files: fileIds,
      } as const;
      addItem(threadId, { ...item, at: nextAt() });
      if (!people.includes(userId)) people.push(userId);
      db.update(threads)
        // Only Codex has service tiers.
        .set({ model, effort, context, fast, serviceTier: agent === 'codex' ? serviceTier : null, access, people })
        .where(eq(threads.id, threadId))
        .run();
      if (agent === 'codex') return sendCodex(threadId, message);
      try {
        // The model, reasoning level, context window and fast mode are fixed when a process starts. A change
        // takes a fresh process, which would kill whatever the current one is doing, so it only happens when
        // that one has nothing going on.
        const old = sessions.get(threadId);
        const changed = old && old.launch !== JSON.stringify(launchOptions(message, proxy));
        if (changed && !old.busy && !pending(old).length && !old.asks.size) close(threadId);
        const session = sessions.get(threadId) ?? start(threadId, message);
        session.access = access;
        session.busy = true;
        session.failed = false;
        // Claude gets the images themselves, ahead of the words about them.
        const pictures = imageIds.map((id) => {
          const { type, file } = images.find(id)!;
          const source = {
            type: 'base64' as const,
            media_type: type as 'image/png',
            data: readFileSync(file, 'base64'),
          };
          return { type: 'image' as const, source };
        });
        const said = withFiles(text, fileIds, session.folder);
        const words = said ? [{ type: 'text' as const, text: said }] : [];
        session.input.push({
          type: 'user',
          message: { role: 'user', content: pictures.length ? [...pictures, ...words] : said },
          parent_tool_use_id: null,
        });
        // Always tell everyone, even if the status did not change: the model or access may have.
        lastShown.delete(threadId);
        sync(threadId);
      } catch (err) {
        fail(threadId, err);
      }
    },

    // Names the thread after its first messages, people's and Claude's, and gives back the name. Null when that
    // did not work out: the thread keeps the name it has. Getting a name is not news.
    async name(threadId: string) {
      const said = titleMessages(db, threadId, TITLE_MESSAGES);
      if (!said.length) return null;
      const title = await inferTitle(query, said).catch((err) => void console.error('Could not name the thread:', err));
      if (title) setThread(threadId, { title }, false);
      return title ?? null;
    },

    // Hands the user's reply to the approval prompt or question that is waiting for it.
    answer(threadId: string, answer: Answer) {
      const codexSession = codexSessions.get(threadId);
      if (codexSession) return answerCodex(threadId, codexSession, answer.toolId, answer);
      const waiting = sessions.get(threadId)?.asks.get(answer.toolId);
      waiting?.(answer);
      return Boolean(waiting);
    },

    // Stops the agent, including Claude's background work or any queued Codex prompts.
    async stop(threadId: string) {
      const codexSession = codexSessions.get(threadId);
      if (codexSession) return stopCodex(threadId, codexSession, true);
      const session = detach(threadId);
      if (!session) return;
      cutShort(threadId, () => note('notice', 'Stopped.'));
      setThread(threadId, { status: 'done' });
      // Ask Claude to wind down first, so its own record of the conversation ends cleanly.
      if (session.busy) {
        const giveUp = new Promise((resolve) => setTimeout(resolve, INTERRUPT_MS).unref());
        await Promise.race([session.running.then((running) => running.interrupt()).catch(() => {}), giveUp]);
      }
      kill(session);
    },

    // Tries again to reach every MCP server that failed in the thread's Claude process, all at once, since one that
    // is down takes 30 seconds to give up. Gives back how each server is doing afterwards. Null when no process
    // runs: the next message starts one, and it connects to every server afresh.
    async reconnect(threadId: string): Promise<McpServer[] | null> {
      const session = sessions.get(threadId);
      // A process that was stopped before it started never comes.
      const running = await session?.running.catch(() => null);
      if (!running) return null;
      const failed = (await running.mcpServerStatus()).filter((server) => server.status === 'failed');
      await Promise.allSettled(failed.map((server) => running.reconnectMcpServer(server.name)));
      // The process may have been stopped or closed while it waited.
      if (sessions.get(threadId) !== session) return null;
      return (await running.mcpServerStatus()).map(({ name, status, error }) => ({ name, status, error }));
    },

    // End work quietly before deleting a thread or shutting down the server.
    end(threadId: string) {
      const session = codexSessions.get(threadId);
      if (session) return stopCodex(threadId, session, false);
      close(threadId);
    },
    shutdown() {
      codexClosing = true;
      return Promise.allSettled([...codexSessions].map(([id, session]) => stopCodex(id, session, false)));
    },
    codexClosing: () => codexClosing,
    codexSendError(threadId: string, message: NewMessage) {
      const session = codexSessions.get(threadId);
      if (!session) return;
      if (session.teardownError) return session.teardownError.message;
      if (session.abort.signal.aborted) return 'Codex is still stopping.';
      if (session.compact || message.text === COMPACT)
        return 'Codex can only compact between turns. Wait for it to finish.';
      if (session.access !== message.access)
        return 'Stop Codex before changing access or send with the current access.';
    },

    // The bubbles the agent is writing right now.
    live: (threadId: string) =>
      sessions.get(threadId)?.translator.live() ?? [...(codexSessions.get(threadId)?.live.values() ?? [])],
  };
}
